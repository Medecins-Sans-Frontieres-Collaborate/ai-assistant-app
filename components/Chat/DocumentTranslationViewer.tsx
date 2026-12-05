'use client';

import {
  IconAlertTriangle,
  IconBrandOnedrive,
  IconDownload,
  IconEye,
  IconFileText,
  IconFileTypeDocx,
  IconLanguage,
  IconLoader2,
} from '@tabler/icons-react';
import React, {
  FC,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import toast from 'react-hot-toast';

import { useTranslations } from 'next-intl';

import { useM365Enabled } from '@/client/hooks/useM365Enabled';

import {
  M365ClientError,
  saveToOneDrive,
} from '@/client/services/m365/m365Client';

import { isPagedDocumentType } from '@/lib/utils/shared/documents/documentSource';
import { pendingPollInterval } from '@/lib/utils/shared/translation/documentMode';

import { isAssistantMessageGroup } from '@/types/chat';
import {
  DOCUMENT_TRANSLATION_FAILURE_DETAIL_MAX_CHARS,
  type DocumentTranslationCardFinishedReference,
  type DocumentTranslationCardReference,
  type DocumentTranslationFailedReference,
  type DocumentTranslationFailureCode,
  type DocumentTranslationPendingReference,
  type DocumentTranslationReference,
  TRANSLATION_EXPIRY_DAYS,
  isFailedTranslationReference,
  isPendingTranslationReference,
  supportsPagedText,
  textVersionFilename,
} from '@/types/documentTranslation';
import type { M365SaveDestination } from '@/types/m365';

import M365FilePickerModal from '@/components/Chat/ChatInput/M365FilePickerModal';
import { DocumentPreviewDialog } from '@/components/Documents/DocumentPreviewDialog';
import { Tooltip } from '@/components/UI/Tooltip';

import { useConversationStore } from '@/client/stores/conversationStore';
import { useSettingsStore } from '@/client/stores/settingsStore';
import { getDocumentTranslationLanguageByCode } from '@/lib/constants/documentTranslationLanguages';

/**
 * Regex to match document translation blob references.
 * Format: [Translation: filename | lang:code | blob:jobId | ext:extension | expires:ISO_TIMESTAMP]
 */
const TRANSLATION_REFERENCE_REGEX =
  /^\[Translation:\s*(.+?)\s*\|\s*lang:([a-zA-Z-]+)\s*\|\s*blob:([a-fA-F0-9-]+)\s*\|\s*ext:([a-zA-Z0-9]+)\s*\|\s*expires:(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)(?:\s*\|\s*src:([A-Za-z0-9!$_.,=-]+):([A-Za-z0-9!$_.,=-]+))?\]$/;

/**
 * Parsed document translation reference.
 */
interface TranslationReference {
  /** Translated filename */
  filename: string;
  /** Target language code */
  languageCode: string;
  /** Job/blob ID */
  jobId: string;
  /** File extension */
  extension: string;
  /** Expiration date */
  expiresAt: Date;
  /** M365 source folder (from the marker's src segment), when present. */
  m365Source?: { driveId: string; parentItemId: string };
}

/**
 * Parses a document translation reference string.
 *
 * @param content - The content string to parse
 * @returns Parsed reference or null if not a valid reference
 */
export function parseTranslationReference(
  content: string,
): TranslationReference | null {
  const match = content.trim().match(TRANSLATION_REFERENCE_REGEX);
  if (!match) return null;
  return {
    filename: match[1],
    languageCode: match[2],
    jobId: match[3],
    extension: match[4],
    expiresAt: new Date(match[5]),
    ...(match[6] &&
      match[7] && {
        m365Source: { driveId: match[6], parentItemId: match[7] },
      }),
  };
}

/**
 * Checks if a content string is a document translation reference.
 *
 * @param content - The content string to check
 * @returns True if the content is a translation reference
 */
export function isDocumentTranslationReference(content: string): boolean {
  return TRANSLATION_REFERENCE_REGEX.test(content.trim());
}

/**
 * Pending marker for ASYNC (batch) translations — persisted as the assistant
 * message content while Azure processes the job, so the in-conversation
 * progress state survives reloads and resumes polling on mount. Rewritten to
 * the final [Translation: …] reference (or a failure line) when polling
 * resolves. Format:
 * [TranslationPending: filename | lang:code | job:jobId | ext:extension | submitted:ISO]
 */
const TRANSLATION_PENDING_REGEX =
  /^\[TranslationPending:\s*(.+?)\s*\|\s*lang:([a-zA-Z-]+)\s*\|\s*job:([a-fA-F0-9-]+)\s*\|\s*ext:([a-zA-Z0-9]+)\s*\|\s*submitted:(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)\]$/;

interface PendingTranslationReference {
  filename: string;
  languageCode: string;
  jobId: string;
  extension: string;
  submittedAt: Date;
}

export function parsePendingTranslationReference(
  content: string,
): PendingTranslationReference | null {
  const match = content.trim().match(TRANSLATION_PENDING_REGEX);
  if (!match) return null;
  return {
    filename: match[1],
    languageCode: match[2],
    jobId: match[3],
    extension: match[4],
    submittedAt: new Date(match[5]),
  };
}

export function isDocumentTranslationPendingReference(
  content: string,
): boolean {
  return TRANSLATION_PENDING_REGEX.test(content.trim());
}

export function formatPendingTranslationReference(
  filename: string,
  languageCode: string,
  jobId: string,
  extension: string,
  submittedAt: string,
): string {
  return `[TranslationPending: ${filename} | lang:${languageCode} | job:${jobId} | ext:${extension} | submitted:${submittedAt}]`;
}

/**
 * Calculates days until expiration.
 */
function getDaysUntilExpiry(expiresAt: Date): number {
  const now = new Date();
  const diffMs = expiresAt.getTime() - now.getTime();
  return Math.ceil(diffMs / (1000 * 60 * 60 * 24));
}

/**
 * Formats the translation reference for storage in message content.
 *
 * @param filename - Translated filename
 * @param languageCode - Target language code
 * @param jobId - Job/blob ID
 * @param extension - File extension
 * @param expiresAt - ISO timestamp string
 * @returns Formatted reference string
 */
export function formatTranslationReference(
  filename: string,
  languageCode: string,
  jobId: string,
  extension: string,
  expiresAt: string,
  m365Source?: { driveId: string; parentItemId: string },
): string {
  // The optional src segment carries the M365 source folder so a reloaded
  // conversation can still offer "save next to original".
  const src = m365Source
    ? ` | src:${m365Source.driveId}:${m365Source.parentItemId}`
    : '';
  return `[Translation: ${filename} | lang:${languageCode} | blob:${jobId} | ext:${extension} | expires:${expiresAt}${src}]`;
}

/**
 * Rewrites the message that carries `pendingMarker` (across all
 * conversations — the user may have switched away) to `newContent`. Handles
 * both legacy assistant messages and assistant_group versions.
 */
function rewritePendingMessage(pendingMarker: string, newContent: string) {
  const { conversations, updateConversation } = useConversationStore.getState();
  for (const conversation of conversations) {
    let changed = false;
    const messages = conversation.messages.map((entry) => {
      if (isAssistantMessageGroup(entry)) {
        const versions = entry.versions.map((version) =>
          typeof version.content === 'string' &&
          version.content.trim() === pendingMarker
            ? ((changed = true), { ...version, content: newContent })
            : version,
        );
        return changed ? { ...entry, versions } : entry;
      }
      if (
        typeof entry.content === 'string' &&
        entry.content.trim() === pendingMarker
      ) {
        changed = true;
        return { ...entry, content: newContent };
      }
      return entry;
    });
    if (changed) {
      updateConversation(conversation.id, { messages });
      return;
    }
  }
}

/**
 * Keyboard focus ring shared by every control of the card, in both themes.
 * The offset colour matches the card's own background.
 */
const FOCUS_RING =
  'focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 focus-visible:ring-offset-2 focus-visible:ring-offset-gray-50 dark:focus-visible:ring-offset-gray-800';

/** The card's secondary actions (preview, text version, save to OneDrive). */
const SECONDARY_BUTTON = `flex items-center gap-2 rounded-lg border border-gray-300 px-3 py-2 text-sm font-medium text-gray-700 hover:bg-gray-200 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-600 dark:text-gray-300 dark:hover:bg-gray-600 ${FOCUS_RING}`;

/** Status polls that may fail in a row before the card stops and offers a retry. */
const MAX_CONSECUTIVE_POLL_FAILURES = 15;

/**
 * The finished reference as the status route sends it. Only the fields the
 * card cannot do without are required; the rest fall back to what the
 * pending reference already said.
 */
type StatusRouteReference = Partial<DocumentTranslationReference> &
  Pick<
    DocumentTranslationReference,
    | 'translatedFilename'
    | 'targetLanguage'
    | 'jobId'
    | 'fileExtension'
    | 'expiresAt'
  >;

/** How a followed batch job ended. */
type PendingOutcome =
  | { status: 'succeeded'; reference: StatusRouteReference }
  | {
      status: 'failed';
      failureCode: DocumentTranslationFailureCode;
      /** The service's own sentence, when it gave one. */
      failureDetail?: string;
    };

/**
 * In-conversation progress card for an async (batch) translation. Polls the
 * status endpoint with backoff and reports how the job ended through
 * `onSettled`, exactly once; what is then stored is the caller's business
 * (the marker path rewrites the message content, the tool-call path
 * replaces the stored record). Either way a reload that still finds the
 * job pending simply remounts this view and polling resumes.
 */
const PendingDocumentTranslation: FC<{
  pending: PendingTranslationReference;
  /** Called once when the job succeeds or fails for good. */
  onSettled: (outcome: PendingOutcome) => void;
  /** Called when polling stops after repeated failures, and when it resumes. */
  onStalledChange?: (stalled: boolean) => void;
}> = ({ pending, onSettled, onStalledChange }) => {
  const t = useTranslations();
  const [stalled, setStalled] = useState(false);
  // The poll loop outlives renders: it reads the latest callbacks from here.
  const onSettledRef = useRef(onSettled);
  const onStalledChangeRef = useRef(onStalledChange);
  useEffect(() => {
    onSettledRef.current = onSettled;
    onStalledChangeRef.current = onStalledChange;
  });

  const languageInfo = getDocumentTranslationLanguageByCode(
    pending.languageCode,
  );
  const languageDisplay = languageInfo
    ? `${languageInfo.nativeName} (${languageInfo.englishName})`
    : pending.languageCode;

  useEffect(() => {
    // Stalled means stopped: this effect runs again when `stalled` flips,
    // and without this it would start a second round of polls at once
    // instead of waiting for "Check again".
    if (stalled) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let consecutiveFailures = 0;
    const startedAt = pending.submittedAt.getTime() || Date.now();
    const settle = (outcome: PendingOutcome) => onSettledRef.current(outcome);

    const poll = async () => {
      if (cancelled) return;
      try {
        const response = await fetch(
          `/api/document-translation/status/${pending.jobId}`,
        );
        // An unmounted card reports nothing: the next mount polls again, so
        // an outcome is reported exactly once (also under StrictMode).
        if (cancelled) return;
        if (response.status === 404) {
          // Job record expired/lost — terminal; the card must not poll
          // forever across future reloads.
          settle({ status: 'failed', failureCode: 'job_not_found' });
          return;
        }
        if (response.ok) {
          consecutiveFailures = 0;
          const json = await response.json();
          const data = json.data ?? json;
          if (cancelled) return;
          if (data.status === 'Succeeded' && data.reference) {
            settle({ status: 'succeeded', reference: data.reference });
            return;
          }
          if (data.status === 'Failed') {
            settle({
              status: 'failed',
              failureCode: 'job_failed',
              ...(typeof data.error === 'string' &&
                data.error.trim() && { failureDetail: data.error.trim() }),
            });
            return;
          }
        } else {
          consecutiveFailures += 1;
        }
      } catch {
        consecutiveFailures += 1;
      }
      if (cancelled) return;
      if (consecutiveFailures >= MAX_CONSECUTIVE_POLL_FAILURES) {
        // Transient-failure ceiling: stop hammering, offer manual retry.
        setStalled(true);
        onStalledChangeRef.current?.(true);
        return;
      }
      timer = setTimeout(poll, pendingPollInterval(Date.now() - startedAt));
    };

    void poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
    // Re-run only for a different job (or a manual retry after a stall).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pending.jobId, stalled]);

  return (
    <div className="my-4">
      <div className="border border-gray-300 dark:border-gray-600 rounded-lg overflow-hidden bg-gray-50 dark:bg-gray-800">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-3">
          <div className="flex min-w-0 items-center gap-3">
            <IconLoader2
              size={20}
              aria-hidden="true"
              className="animate-spin text-blue-500 flex-shrink-0 motion-reduce:animate-none"
            />
            <div className="min-w-0">
              <p className="text-sm font-medium text-gray-900 dark:text-white break-words">
                {t('documentTranslation.pendingTitle', {
                  filename: pending.filename,
                })}
              </p>
              <div className="flex items-center gap-2 mt-0.5">
                <IconLanguage
                  size={14}
                  aria-hidden="true"
                  className="text-indigo-500"
                />
                <span className="text-xs text-gray-600 dark:text-gray-400">
                  {t('documentTranslation.translatingInto', {
                    language: languageDisplay,
                  })}
                </span>
              </div>
            </div>
          </div>
          {stalled && (
            <button
              type="button"
              onClick={() => {
                setStalled(false);
                onStalledChangeRef.current?.(false);
              }}
              className={`flex flex-shrink-0 items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg bg-blue-600 hover:bg-blue-700 text-white ${FOCUS_RING}`}
            >
              {t('documentTranslation.retryPolling')}
            </button>
          )}
        </div>
        <div className="px-4 py-3 border-t border-gray-300 dark:border-gray-600">
          <p className="text-xs text-gray-500 dark:text-gray-400">
            {stalled
              ? t('documentTranslation.pollingStalled')
              : t('documentTranslation.pendingHint')}
          </p>
        </div>
      </div>
    </div>
  );
};

/**
 * The card of a finished translation: download, text version, preview of
 * the pages, and saving back to OneDrive. Fed by both ways a translation
 * reaches the chat (the marker and the tool-call record).
 */
const FinishedDocumentTranslation: FC<{ reference: TranslationReference }> = ({
  reference,
}) => {
  const t = useTranslations();
  const [isDownloading, setIsDownloading] = useState(false);
  const [isExportingText, setIsExportingText] = useState(false);

  // Calculate expiration state
  const daysUntilExpiry = getDaysUntilExpiry(reference.expiresAt);
  const isExpired = daysUntilExpiry <= 0;
  const showExpirationWarning = daysUntilExpiry > 0 && daysUntilExpiry <= 2;
  // A document with pages (not plain text) can be looked at before it is
  // downloaded, as long as it is kept.
  const canPreview = !isExpired && isPagedDocumentType(reference.extension);

  // Get language info
  const languageInfo = getDocumentTranslationLanguageByCode(
    reference.languageCode,
  );
  const languageDisplay = languageInfo
    ? `${languageInfo.nativeName} (${languageInfo.englishName})`
    : reference?.languageCode || 'Unknown';
  const isUnofficialLanguage =
    !!languageInfo && !languageInfo.officiallySupported;

  // §1 third pass: save the finished translation back to OneDrive. Gated
  // like every M365 surface: flag AND per-user connect opt-in.
  const { translationEnabled } = useM365Enabled();
  const m365Connected = useSettingsStore((s) => s.m365Connected);
  const canSaveToOneDrive = translationEnabled && m365Connected;
  const [isSaving, setIsSaving] = useState(false);
  const [savePickerOpen, setSavePickerOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);

  const fetchTranslatedBlob = useCallback(async (): Promise<Blob> => {
    if (!reference) throw new Error('No reference');
    const response = await fetch(
      `/api/document-translation/content/${reference.jobId}?filename=${encodeURIComponent(reference.filename)}&ext=${reference.extension}`,
    );
    if (!response.ok) {
      if (response.status === 404) {
        throw new Error(t('documentTranslation.documentNotFound'));
      }
      throw new Error(t('documentTranslation.downloadFailed'));
    }
    return response.blob();
  }, [reference, t]);

  // Every save is an explicit user action on a named target — the folder
  // pick (or the labelled next-to-original button) is the confirmation.
  const saveTranslationTo = useCallback(
    async (target: { driveId: string; parentId?: string }) => {
      if (!reference || isExpired || isSaving) return;
      setIsSaving(true);
      const toastId = toast.loading(t('documentTranslation.savingToOneDrive'));
      try {
        const blob = await fetchTranslatedBlob();
        const result = await saveToOneDrive(blob, reference.filename, target);
        toast.success(
          result.webUrl ? (
            <span>
              {t('documentTranslation.savedToOneDrive', {
                name: result.name,
              })}{' '}
              <a
                href={result.webUrl}
                target="_blank"
                rel="noreferrer"
                className="font-medium text-blue-600 underline dark:text-blue-400"
              >
                {t('documentTranslation.openInOneDrive')}
              </a>
            </span>
          ) : (
            t('documentTranslation.savedToOneDrive', { name: result.name })
          ),
          { id: toastId, duration: 6000 },
        );
      } catch (error) {
        const key =
          error instanceof M365ClientError && error.code === 'M365_FORBIDDEN'
            ? 'documentTranslation.saveForbidden'
            : 'documentTranslation.saveToOneDriveFailed';
        toast.error(t(key), { id: toastId });
      } finally {
        setIsSaving(false);
      }
    },
    [reference, isExpired, isSaving, fetchTranslatedBlob, t],
  );

  const handlePickSaveFolder = useCallback(
    (destination: M365SaveDestination) => {
      void saveTranslationTo({
        driveId: destination.driveId,
        parentId: destination.itemId ?? undefined,
      });
    },
    [saveTranslationTo],
  );

  /**
   * Fetches a file of this translation and hands it to the browser as a
   * download. Shared by the translated file and its text version.
   */
  const downloadFile = useCallback(
    async (url: string, filename: string, setBusy: (busy: boolean) => void) => {
      if (isExpired) return;
      setBusy(true);
      try {
        const response = await fetch(url);
        if (!response.ok) {
          throw new Error(
            response.status === 404
              ? t('documentTranslation.documentNotFound')
              : t('documentTranslation.downloadFailed'),
          );
        }

        const objectUrl = URL.createObjectURL(await response.blob());
        const a = document.createElement('a');
        a.href = objectUrl;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(objectUrl);

        toast.success(t('documentTranslation.downloadSuccess'));
      } catch (error) {
        const errorMessage =
          error instanceof Error ? error.message : 'Unknown error';
        toast.error(errorMessage);
        console.error('[DocumentTranslationViewer] Download error:', error);
      } finally {
        setBusy(false);
      }
    },
    [isExpired, t],
  );

  // The translated file, layout preserved.
  const handleDownload = useCallback(() => {
    if (!reference) return;
    void downloadFile(
      `/api/document-translation/content/${reference.jobId}?filename=${encodeURIComponent(reference.filename)}&ext=${reference.extension}`,
      reference.filename,
      setIsDownloading,
    );
  }, [reference, downloadFile]);

  // The text version: an editable Word file, one page per source page.
  const handleDownloadTextVersion = useCallback(() => {
    if (!reference) return;
    void downloadFile(
      `/api/document-translation/export/${reference.jobId}?format=docx`,
      textVersionFilename(reference.filename),
      setIsExportingText,
    );
  }, [reference, downloadFile]);

  return (
    <div className="my-4">
      {/* Main container */}
      <div className="border border-gray-300 dark:border-gray-600 rounded-lg overflow-hidden bg-gray-50 dark:bg-gray-800">
        {/* Header with language badge. It wraps: in the chat column the
            actions drop under the file name instead of overflowing. */}
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-3 bg-gray-100 dark:bg-gray-700 border-b border-gray-300 dark:border-gray-600">
          <div className="flex min-w-0 items-center gap-3">
            <IconFileText
              size={20}
              aria-hidden="true"
              className="text-blue-500 flex-shrink-0"
            />
            <div className="min-w-0">
              <p className="text-sm font-medium text-gray-900 dark:text-white break-words">
                {reference.filename}
              </p>
              <div className="flex items-center gap-2 mt-0.5">
                <IconLanguage
                  size={14}
                  aria-hidden="true"
                  className="text-indigo-500"
                />
                <span className="text-xs text-gray-600 dark:text-gray-400">
                  {t('documentTranslation.translatedTo', {
                    language: languageDisplay,
                  })}
                </span>
                {isUnofficialLanguage && (
                  <Tooltip
                    content={t('documentTranslation.unofficialLanguageWarning')}
                    position="bottom"
                    multiline
                  >
                    <IconAlertTriangle
                      size={14}
                      className="text-amber-600 dark:text-amber-400"
                      aria-label={t('documentTranslation.unofficialBadgeLabel')}
                    />
                  </Tooltip>
                )}
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* OneDrive save-back: "next to original" when the source came
                from M365 (write access permitting), else via folder picker. */}
            {canSaveToOneDrive && !isExpired && (
              <>
                {reference.m365Source && (
                  <button
                    onClick={() =>
                      void saveTranslationTo({
                        driveId: reference.m365Source!.driveId,
                        parentId: reference.m365Source!.parentItemId,
                      })
                    }
                    disabled={isSaving}
                    className={SECONDARY_BUTTON}
                    title={t('documentTranslation.saveNextToOriginalHint')}
                  >
                    <IconBrandOnedrive
                      size={16}
                      aria-hidden="true"
                      className="text-blue-500"
                    />
                    {t('documentTranslation.saveNextToOriginal')}
                  </button>
                )}
                <button
                  onClick={() => setSavePickerOpen(true)}
                  disabled={isSaving}
                  className={SECONDARY_BUTTON}
                >
                  {isSaving ? (
                    <IconLoader2
                      size={16}
                      aria-hidden="true"
                      className="animate-spin"
                    />
                  ) : (
                    <IconBrandOnedrive
                      size={16}
                      aria-hidden="true"
                      className="text-blue-500"
                    />
                  )}
                  {t('documentTranslation.saveToOneDrive')}
                </button>
              </>
            )}

            {/* Preview: the translation's pages, beside its original's */}
            {canPreview && (
              <button
                onClick={() => setPreviewOpen(true)}
                className={SECONDARY_BUTTON}
              >
                <IconEye size={16} aria-hidden="true" />
                {t('documentTranslation.preview')}
              </button>
            )}

            {/* Text version: only for formats with a page-level text view */}
            {supportsPagedText(reference.extension) && !isExpired && (
              <button
                onClick={handleDownloadTextVersion}
                disabled={isExportingText}
                title={t('documentTranslation.textVersionHint')}
                className={SECONDARY_BUTTON}
              >
                {isExportingText ? (
                  <IconLoader2
                    size={16}
                    aria-hidden="true"
                    className="animate-spin"
                  />
                ) : (
                  <IconFileTypeDocx size={16} aria-hidden="true" />
                )}
                {t('documentTranslation.textVersion')}
              </button>
            )}

            {/* Download button */}
            <button
              onClick={handleDownload}
              disabled={isDownloading || isExpired}
              className={`flex items-center gap-2 px-4 py-2 text-sm font-medium rounded-lg transition-colors ${FOCUS_RING} ${
                isDownloading || isExpired
                  ? 'bg-gray-300 dark:bg-gray-600 text-gray-500 dark:text-gray-400 cursor-not-allowed'
                  : 'bg-blue-600 hover:bg-blue-700 text-white'
              }`}
            >
              {isDownloading ? (
                <>
                  <IconLoader2
                    size={16}
                    aria-hidden="true"
                    className="animate-spin"
                  />
                  {t('documentTranslation.downloading')}
                </>
              ) : (
                <>
                  <IconDownload size={16} aria-hidden="true" />
                  {t('documentTranslation.download')}
                </>
              )}
            </button>
          </div>
        </div>

        {canPreview && (
          <DocumentPreviewDialog
            isOpen={previewOpen}
            onClose={() => setPreviewOpen(false)}
            title={reference.filename}
            versions={[
              {
                source: {
                  kind: 'translation',
                  id: reference.jobId,
                  type: reference.extension.toLowerCase(),
                },
                label: t('documentTranslation.previewTranslated'),
              },
              {
                source: {
                  kind: 'translation-original',
                  id: reference.jobId,
                  type: reference.extension.toLowerCase(),
                },
                label: t('documentTranslation.previewOriginal'),
              },
            ]}
          />
        )}

        {/* Folder picker for the OneDrive save-back */}
        <M365FilePickerModal
          isOpen={savePickerOpen}
          onClose={() => setSavePickerOpen(false)}
          onPickFolder={handlePickSaveFolder}
        />

        {/* Expiration info */}
        <div className="px-4 py-3">
          {isExpired ? (
            <div className="flex items-center gap-2 text-red-600 dark:text-red-400">
              <IconAlertTriangle size={16} aria-hidden="true" />
              <span className="text-sm">
                {t('documentTranslation.expired')}
              </span>
            </div>
          ) : showExpirationWarning ? (
            <div className="flex items-center gap-2 text-amber-600 dark:text-amber-400">
              <IconAlertTriangle size={16} aria-hidden="true" />
              <span className="text-sm">
                {t('documentTranslation.expiresSoon', {
                  days: daysUntilExpiry,
                })}
              </span>
            </div>
          ) : (
            <p className="text-xs text-gray-500 dark:text-gray-400">
              {t('documentTranslation.expires', {
                days: daysUntilExpiry || TRANSLATION_EXPIRY_DAYS,
              })}
            </p>
          )}
        </div>
      </div>
    </div>
  );
};

/**
 * The card of a batch translation that ended without a file. It says so in
 * words and with an icon, never by colour alone, and offers no control.
 */
const FailedDocumentTranslation: FC<{
  failed: DocumentTranslationFailedReference;
}> = ({ failed }) => {
  const t = useTranslations();
  const reason =
    failed.failureCode === 'job_not_found'
      ? t('documentTranslation.failedJobNotFound')
      : (failed.failureDetail ?? t('documentTranslation.failedNoDetail'));
  return (
    <div className="my-4 flex items-start gap-3 rounded-lg border border-red-200 bg-red-50 p-4 dark:border-red-800 dark:bg-red-900/20">
      <IconAlertTriangle
        size={20}
        aria-hidden="true"
        className="mt-0.5 flex-shrink-0 text-red-600 dark:text-red-400"
      />
      <div className="min-w-0">
        <p className="text-sm font-medium text-red-700 dark:text-red-300 break-words">
          {t('documentTranslation.failedTitle', {
            filename: failed.originalFilename,
          })}
        </p>
        <p className="mt-0.5 text-sm text-red-600 dark:text-red-400 break-words">
          {reason}
        </p>
      </div>
    </div>
  );
};

/**
 * The marker path (the translation dialog): the message content IS one
 * marker. A pending marker is rewritten in the stored message to the
 * finished marker, or to a plain failure line, when its job ends.
 */
const MarkerDocumentTranslation: FC<{ content: string }> = ({ content }) => {
  const t = useTranslations();
  const reference = useMemo(
    () => parseTranslationReference(content),
    [content],
  );
  // Async (batch) translation still in flight → progress card with polling.
  const pending = useMemo(
    () => parsePendingTranslationReference(content),
    [content],
  );

  const settleMarker = useCallback(
    (outcome: PendingOutcome) => {
      const marker = content.trim();
      if (outcome.status === 'succeeded') {
        rewritePendingMessage(
          marker,
          formatTranslationReference(
            outcome.reference.translatedFilename,
            outcome.reference.targetLanguage,
            outcome.reference.jobId,
            outcome.reference.fileExtension,
            outcome.reference.expiresAt,
            outcome.reference.m365Source,
          ),
        );
        toast.success(t('documentTranslation.translationSuccess'));
        return;
      }
      const failureLine = t('documentTranslation.asyncFailed', {
        error:
          outcome.failureCode === 'job_not_found'
            ? t('documentTranslation.jobNotFound')
            : (outcome.failureDetail ?? 'Unknown error'),
      });
      rewritePendingMessage(marker, failureLine);
      // A lost job record is not news worth a toast; a failed job is.
      if (outcome.failureCode === 'job_failed') toast.error(failureLine);
    },
    [content, t],
  );

  if (reference) return <FinishedDocumentTranslation reference={reference} />;
  if (pending) {
    return (
      <PendingDocumentTranslation pending={pending} onSettled={settleMarker} />
    );
  }
  // Neither marker: say so instead of rendering nothing.
  return (
    <div className="my-4 p-4 border border-red-200 bg-red-50 dark:border-red-800 dark:bg-red-900/20 rounded-lg">
      <p className="text-sm text-red-600 dark:text-red-400">
        {t('documentTranslation.invalidReference')}
      </p>
    </div>
  );
};

/**
 * The finished reference to store once the status route reports success:
 * the route's own fields, completed from the pending reference.
 */
function finishedFromStatus(
  pending: DocumentTranslationPendingReference,
  status: StatusRouteReference,
): DocumentTranslationCardFinishedReference {
  return {
    originalFilename: status.originalFilename ?? pending.originalFilename,
    originalFileUrl: status.originalFileUrl ?? pending.originalFileUrl,
    translatedFilename: status.translatedFilename,
    jobId: pending.jobId,
    expiresAt: status.expiresAt,
    targetLanguage: status.targetLanguage,
    targetLanguageName: status.targetLanguageName ?? pending.targetLanguageName,
    fileExtension: status.fileExtension,
    ...(status.m365Source && { m365Source: status.m365Source }),
  };
}

/** The failure to store in place of a pending reference whose job failed. */
function failedFromOutcome(
  pending: DocumentTranslationPendingReference,
  outcome: Extract<PendingOutcome, { status: 'failed' }>,
): DocumentTranslationFailedReference {
  return {
    failed: true,
    jobId: pending.jobId,
    originalFilename: pending.originalFilename,
    translatedFilename: pending.translatedFilename,
    targetLanguage: pending.targetLanguage,
    targetLanguageName: pending.targetLanguageName,
    fileExtension: pending.fileExtension,
    failureCode: outcome.failureCode,
    ...(outcome.failureDetail && {
      failureDetail: outcome.failureDetail.slice(
        0,
        DOCUMENT_TRANSLATION_FAILURE_DETAIL_MAX_CHARS,
      ),
    }),
  };
}

/**
 * Outcomes of batch jobs that are known but not stored yet, by job id.
 *
 * A job can end while its reply is still streaming: there is then no
 * stored tool-call record to write the outcome to. It waits here, outside
 * any one card (the card may be drawn again when the reply is stored), and
 * leaves as soon as the store takes it. Lives for the page only: after a
 * reload a still-pending record simply polls once more.
 */
const unsavedOutcomes = new Map<string, DocumentTranslationCardReference>();

/**
 * Forgets every outcome that is waiting to be stored. For a page that
 * starts over without reloading, and for tests, which share this module.
 *
 * @returns Nothing. A job forgotten here is followed again by its card.
 */
export function clearUnsavedTranslationOutcomes(): void {
  unsavedOutcomes.clear();
}

/**
 * Writes a job's waiting outcome to its stored record, if it has one yet.
 *
 * @param jobId - The batch job.
 * @returns True when nothing is left to write for the job (it was stored
 *   now, or nothing was waiting); false when the record does not exist yet.
 */
function saveUnsavedOutcome(jobId: string): boolean {
  const outcome = unsavedOutcomes.get(jobId);
  if (!outcome) return true;
  // Taken out first: a successful write notifies the store's listeners,
  // which call this again.
  unsavedOutcomes.delete(jobId);
  if (
    useConversationStore.getState().settleDocumentTranslation(jobId, outcome)
  ) {
    return true;
  }
  unsavedOutcomes.set(jobId, outcome);
  return false;
}

/**
 * The tool-call path (a translation asked for in chat): the card is drawn
 * from the `document_translation` of a stored tool-call record.
 *
 * When a pending job ends, the stored record is replaced through the
 * conversation store (settleDocumentTranslation), so a reload shows the
 * outcome and does not poll again. A reply that is still streaming has no
 * stored record yet: the outcome then waits (unsavedOutcomes) and is
 * written once the record exists, and until then the card shows it and
 * does not fall back to polling, even when it is drawn again.
 *
 * Screen readers: one polite status line says that a translation is
 * running, then that it is ready or has failed. A card that is already
 * finished when it appears (a reloaded conversation) announces nothing.
 * The card never moves focus.
 */
const StructuredDocumentTranslation: FC<{
  reference: DocumentTranslationCardReference;
}> = ({ reference }) => {
  const t = useTranslations();
  // A card drawn again for a job whose outcome is known but not stored yet
  // (the reply was still streaming) starts from that outcome: it does not
  // poll or announce a second time.
  const [settled, setSettled] =
    useState<DocumentTranslationCardReference | null>(
      () => unsavedOutcomes.get(reference.jobId) ?? null,
    );
  const current =
    settled &&
    settled.jobId === reference.jobId &&
    isPendingTranslationReference(reference)
      ? settled
      : reference;

  const describePending = (): string =>
    t('documentTranslation.statusPending', {
      filename: reference.originalFilename,
      language: reference.targetLanguageName,
    });
  const [announcement, setAnnouncement] = useState<string>(() =>
    isPendingTranslationReference(reference) && !settled
      ? describePending()
      : '',
  );

  // An outcome that could not be stored (no record yet) is written as soon
  // as the record exists: when the reply finishes streaming, the store
  // changes and the write is tried again.
  const jobId = reference.jobId;
  useEffect(() => {
    if (!settled) return;
    if (saveUnsavedOutcome(jobId)) return;
    const unsubscribe = useConversationStore.subscribe(() => {
      if (saveUnsavedOutcome(jobId)) unsubscribe();
    });
    return unsubscribe;
  }, [settled, jobId]);

  const handleSettled = (outcome: PendingOutcome): void => {
    if (!isPendingTranslationReference(reference)) return;
    const succeeded = outcome.status === 'succeeded';
    const next: DocumentTranslationCardReference = succeeded
      ? finishedFromStatus(reference, outcome.reference)
      : failedFromOutcome(reference, outcome);
    // Kept aside first; the effect above stores it, now or once the reply
    // it belongs to has been stored.
    unsavedOutcomes.set(reference.jobId, next);
    setSettled(next);
    setAnnouncement(
      t(
        succeeded
          ? 'documentTranslation.statusReady'
          : 'documentTranslation.statusFailed',
        { filename: reference.originalFilename },
      ),
    );
  };

  const handleStalledChange = (stalled: boolean): void => {
    setAnnouncement(
      stalled ? t('documentTranslation.pollingStalled') : describePending(),
    );
  };

  // The shapes the two cards below were written for (the marker's fields).
  const pending = useMemo<PendingTranslationReference | null>(
    () =>
      isPendingTranslationReference(current)
        ? {
            filename: current.originalFilename,
            languageCode: current.targetLanguage,
            jobId: current.jobId,
            extension: current.fileExtension,
            submittedAt: new Date(current.submittedAt),
          }
        : null,
    [current],
  );
  const finished = useMemo<TranslationReference | null>(
    () =>
      isPendingTranslationReference(current) ||
      isFailedTranslationReference(current)
        ? null
        : {
            filename: current.translatedFilename,
            languageCode: current.targetLanguage,
            jobId: current.jobId,
            extension: current.fileExtension,
            expiresAt: new Date(current.expiresAt),
            ...(current.m365Source && { m365Source: current.m365Source }),
          },
    [current],
  );

  return (
    <div
      role="group"
      aria-label={t('documentTranslation.cardLabel', {
        filename: current.originalFilename,
      })}
    >
      <p
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
      >
        {announcement}
      </p>
      {pending ? (
        <PendingDocumentTranslation
          pending={pending}
          onSettled={handleSettled}
          onStalledChange={handleStalledChange}
        />
      ) : finished ? (
        <FinishedDocumentTranslation reference={finished} />
      ) : isFailedTranslationReference(current) ? (
        <FailedDocumentTranslation failed={current} />
      ) : null}
    </div>
  );
};

/** What {@link DocumentTranslationViewer} is given: one of the two. */
export interface DocumentTranslationViewerProps {
  /**
   * The marker path: message content that is one `[Translation: …]` or
   * `[TranslationPending: …]` marker (the translation dialog writes it).
   */
  content?: string;
  /**
   * The tool-call path: the `document_translation` of a stored tool-call
   * record (finished, pending or failed). Wins when both are given.
   */
  reference?: DocumentTranslationCardReference;
}

/**
 * The card of a whole-file translation in a conversation: progress while a
 * batch job runs, then download, text version, preview and saving back to
 * OneDrive.
 *
 * @param props.content - A translation marker (the dialog flow).
 * @param props.reference - A tool-call record's translation (chat tools).
 * @returns The card; an "invalid reference" box when neither is usable.
 *   Failures of the card's own requests are shown as toasts, never thrown.
 *
 * @example
 * <DocumentTranslationViewer content="[Translation: a_fr.docx | lang:fr | …]" />
 * <DocumentTranslationViewer reference={toolCall.document_translation} />
 */
export const DocumentTranslationViewer: FC<DocumentTranslationViewerProps> = ({
  content,
  reference,
}) =>
  reference ? (
    <StructuredDocumentTranslation reference={reference} />
  ) : (
    <MarkerDocumentTranslation content={content ?? ''} />
  );

export default DocumentTranslationViewer;
