/**
 * Document Translation Type Definitions
 *
 * Types and constants for Azure Document Translation feature.
 * Supports synchronous single-file translation with optional glossary.
 */

/**
 * Supported document formats for Azure Document Translation (synchronous API).
 * Source: https://learn.microsoft.com/en-us/azure/ai-services/translator/document-translation/overview
 */
export const DOCUMENT_TRANSLATION_FORMATS = [
  '.txt', // Plain text
  '.html',
  '.htm', // HTML
  '.docx', // Word
  '.xlsx', // Excel
  '.pptx', // PowerPoint
  '.pptm', // PowerPoint, macro-enabled (sent as a .pptx copy)
  '.ppsx', // PowerPoint show (sent as a .pptx copy)
  '.potx', // PowerPoint template (sent as a .pptx copy)
  '.ppt', // PowerPoint 97 (converted to .pptx first)
  '.msg', // Outlook
  '.xlf',
  '.xliff', // XLIFF
  '.csv', // CSV
  '.tsv',
  '.tab', // TSV
  '.mhtml',
  '.mht', // MHTML
] as const;

export type DocumentTranslationFormat =
  (typeof DOCUMENT_TRANSLATION_FORMATS)[number];

/**
 * Presentations. They go through the batch API like PDFs (the synchronous
 * endpoint's size limit is too small for decks with pictures), are read
 * slide by slide, and come back as the person's own package with the
 * translated text put in (lib/services/documentTranslation/deck).
 */
export const PRESENTATION_EXTENSIONS = [
  'pptx',
  'pptm',
  'ppsx',
  'potx',
  'ppt',
] as const;

/** Whether an extension (no dot, any case) is a presentation. */
export function isPresentationExtension(extension: string): boolean {
  return (PRESENTATION_EXTENSIONS as readonly string[]).includes(
    extension.toLowerCase(),
  );
}

/**
 * Formats routed through the ASYNCHRONOUS (batch) Document Translation API.
 * The synchronous document:translate endpoint does not handle PDFs; the
 * batch API does. Batch translations upload the source, submit a
 * storageType:'File' batch targeting the standard translated-blob path, and
 * the client polls /api/document-translation/status/{jobId} until done.
 */
export const ASYNC_DOCUMENT_TRANSLATION_FORMATS = [
  '.pdf',
  ...PRESENTATION_EXTENSIONS.map((extension) => `.${extension}` as const),
] as const;

/** Whether a filename must take the async (batch) translation path. */
export function requiresAsyncTranslation(filename: string): boolean {
  const ext = `.${filename.split('.').pop()?.toLowerCase() ?? ''}`;
  return (ASYNC_DOCUMENT_TRANSLATION_FORMATS as readonly string[]).includes(
    ext,
  );
}

/**
 * Glossary file formats supported by Azure Document Translation.
 */
export const GLOSSARY_FORMATS = ['.csv', '.tsv', '.xlf', '.xliff'] as const;

export type GlossaryFormat = (typeof GLOSSARY_FORMATS)[number];

/**
 * Content types for document formats used in multipart requests.
 */
export const DOCUMENT_CONTENT_TYPES: Record<string, string> = {
  txt: 'text/plain',
  html: 'text/html',
  htm: 'text/html',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  pptm: 'application/vnd.ms-powerpoint.presentation.macroEnabled.12',
  ppsx: 'application/vnd.openxmlformats-officedocument.presentationml.slideshow',
  potx: 'application/vnd.openxmlformats-officedocument.presentationml.template',
  ppt: 'application/vnd.ms-powerpoint',
  msg: 'application/vnd.ms-outlook',
  xlf: 'application/xliff+xml',
  xliff: 'application/xliff+xml',
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  tab: 'text/tab-separated-values',
  mhtml: 'message/rfc822',
  mht: 'message/rfc822',
};

/**
 * Content types for glossary formats.
 */
export const GLOSSARY_CONTENT_TYPES: Record<string, string> = {
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  xlf: 'application/xliff+xml',
  xliff: 'application/xliff+xml',
};

/**
 * File extensions whose translations can be read page by page, and therefore
 * exported as a text version (DOCX). Shared by the server routes that build
 * the page text and the viewer that offers the download.
 */
const PAGED_TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  'pdf',
  // A translated presentation is never a .ppt: it is converted first.
  'pptx',
  'pptm',
  'ppsx',
  'potx',
]);

/**
 * Whether a translated file's format supports the page-level text view and
 * the text-version export.
 *
 * @param extension - File extension without the dot (case-insensitive).
 */
export function supportsPagedText(extension: string): boolean {
  return PAGED_TEXT_EXTENSIONS.has(extension.toLowerCase());
}

/**
 * Whether an uploaded file can be translated as a whole document and read
 * page by page: a paged format, or a .ppt (converted to .pptx first).
 *
 * @param extension - The upload's extension without the dot.
 */
export function supportsWholeDocument(extension: string): boolean {
  return supportsPagedText(extension) || extension.toLowerCase() === 'ppt';
}

/**
 * Filename of a translation's text version: the translated file's name with
 * a `.docx` extension.
 *
 * @example textVersionFilename('guide_es.pdf') // 'guide_es.docx'
 */
export function textVersionFilename(translatedFilename: string): string {
  const lastDot = translatedFilename.lastIndexOf('.');
  const base =
    lastDot > 0 ? translatedFilename.slice(0, lastDot) : translatedFilename;
  return `${base}.docx`;
}

/** Number of days before translated document expires in blob storage */
export const TRANSLATION_EXPIRY_DAYS = 7;

/**
 * Container in the dedicated translation STAGING storage account
 * (AZURE_BLOB_STORAGE_STAGING_NAME / _EU). Scratch space the Azure
 * Translator batch service reads/writes via short-lived SAS; blobs are
 * auto-purged by the account's 1-day lifecycle rule. User-data storage
 * accounts are never exposed to the Translator.
 */
export const TRANSLATION_STAGING_CONTAINER = 'doc-translation-staging';

/** Maximum document size for synchronous translation (40MB per Azure docs) */
export const MAX_DOCUMENT_SIZE = 40 * 1024 * 1024;

/** Maximum glossary file size (1MB) */
export const MAX_GLOSSARY_SIZE = 1 * 1024 * 1024;

/**
 * Options for document translation request.
 */
export interface DocumentTranslationOptions {
  /** Target language code (required) - e.g., 'es', 'fr', 'de' */
  targetLanguage: string;

  /** Source language code (optional) - auto-detected if not provided */
  sourceLanguage?: string;

  /** Custom translation category (optional) - for custom translation models */
  category?: string;

  /**
   * Cancels the request to the translation service (optional). The call
   * then rejects with the signal's reason, as `fetch` does.
   */
  signal?: AbortSignal;
}

/**
 * Request payload for document translation API.
 */
export interface DocumentTranslationRequest {
  /** The document file to translate */
  document: File;

  /** Target language code */
  targetLanguage: string;

  /** Source language code (optional) */
  sourceLanguage?: string;

  /** Glossary file (optional) */
  glossary?: File;

  /** Custom output filename (optional) */
  customOutputFilename?: string;
}

/**
 * Reference to a translated document stored in blob storage.
 * Similar to TranscriptReference for transcriptions.
 */
/**
 * Returned by the translate route for ASYNC (batch) jobs: everything the UI
 * needs to render an in-conversation pending state and to finalize the full
 * reference once /status reports Succeeded.
 */
export interface DocumentTranslationPendingReference {
  async: true;
  jobId: string;
  originalFilename: string;
  originalFileUrl: string;
  translatedFilename: string;
  targetLanguage: string;
  targetLanguageName: string;
  fileExtension: string;
  submittedAt: string;
}

export interface DocumentTranslationReference {
  /** Original filename before translation */
  originalFilename: string;

  /** URL to download the original uploaded file */
  originalFileUrl: string;

  /** Translated document filename */
  translatedFilename: string;

  /** Unique job/blob identifier */
  jobId: string;

  /**
   * Path in blob storage. It begins with the person's directory id and is
   * of no use to a browser (downloads go by `jobId` through the content
   * route), so it never travels on a chat tool-call record: see
   * {@link DocumentTranslationCardFinishedReference}.
   */
  blobPath: string;

  /**
   * When the source came from OneDrive/SharePoint: its containing folder,
   * so the viewer can offer "save next to original". Absent for uploads.
   */
  m365Source?: { driveId: string; parentItemId: string };

  /** ISO timestamp when the translation expires */
  expiresAt: string;

  /** Target language code */
  targetLanguage: string;

  /** Target language display name in English */
  targetLanguageName: string;

  /** File extension */
  fileExtension: string;
}

/**
 * What a started translation hands back, whoever started it (the translate
 * route or the `translate_document` chat tool): the finished reference for
 * formats translated at once, or the pending reference of a batch job (PDF
 * and presentations) that the status route finishes. `async: true` marks
 * the pending one.
 */
export type DocumentTranslationResultReference =
  | DocumentTranslationReference
  | DocumentTranslationPendingReference;

/** Why a batch translation that was started has no file to offer. */
export const DOCUMENT_TRANSLATION_FAILURE_CODES = [
  /** The translation service reported the job as failed. */
  'job_failed',
  /** The job's record is gone (expired or lost), so it can never finish. */
  'job_not_found',
] as const;

export type DocumentTranslationFailureCode =
  (typeof DOCUMENT_TRANSLATION_FAILURE_CODES)[number];

/** Longest failure detail kept on a stored reference. */
export const DOCUMENT_TRANSLATION_FAILURE_DETAIL_MAX_CHARS = 500;

/**
 * A batch translation that ended without a file. The browser writes it in
 * place of the pending reference on the stored tool-call record once the
 * status route says so: the card then shows the failure and never polls
 * again. The server never produces it.
 */
export interface DocumentTranslationFailedReference {
  failed: true;
  jobId: string;
  originalFilename: string;
  translatedFilename: string;
  targetLanguage: string;
  targetLanguageName: string;
  fileExtension: string;
  /** Which kind of failure it was; the card words it for the person. */
  failureCode: DocumentTranslationFailureCode;
  /** The service's own sentence, when it gave one. */
  failureDetail?: string;
}

/**
 * A finished translation as a chat tool-call record carries it: everything
 * the card under the reply uses, and NOT the storage path. The record is
 * kept in the browser's conversation storage and travels with anything
 * that copies a conversation, so it holds no more than the card needs.
 */
export type DocumentTranslationCardFinishedReference = Omit<
  DocumentTranslationReference,
  'blobPath'
>;

/**
 * Everything a stored tool-call record's `document_translation` can hold:
 * what the server sent (finished or pending), or the failure the browser
 * recorded when a pending job did not finish.
 */
export type DocumentTranslationCardReference =
  | DocumentTranslationCardFinishedReference
  | DocumentTranslationPendingReference
  | DocumentTranslationFailedReference;

/**
 * A started translation as it is put on a chat tool-call record: the
 * reference without what only the server needs (the storage path of a
 * finished translation).
 *
 * @param started - What the translation service returned.
 * @returns The reference for the record. A pending reference is returned
 *   as it is; a finished one as a copy without `blobPath`.
 */
export function toCardTranslationReference(
  started: DocumentTranslationResultReference,
):
  | DocumentTranslationCardFinishedReference
  | DocumentTranslationPendingReference {
  if ('async' in started && started.async === true) return started;
  const { blobPath: _serverOnly, ...forCard } =
    started as DocumentTranslationReference;
  return forCard;
}

/**
 * Whether a card reference is a batch job still to be followed.
 *
 * @param reference - A stored `document_translation` value.
 * @returns True only for the pending reference (`async: true`).
 */
export function isPendingTranslationReference(
  reference: DocumentTranslationCardReference,
): reference is DocumentTranslationPendingReference {
  return 'async' in reference && reference.async === true;
}

/**
 * Whether a card reference records a batch job that failed.
 *
 * @param reference - A stored `document_translation` value.
 * @returns True only for the failed reference (`failed: true`).
 */
export function isFailedTranslationReference(
  reference: DocumentTranslationCardReference,
): reference is DocumentTranslationFailedReference {
  return 'failed' in reference && reference.failed === true;
}

/**
 * Response from the document translation API endpoint.
 */
export interface DocumentTranslationResponse {
  /** Whether translation succeeded */
  success: boolean;

  /** Translation reference (on success) */
  reference?: DocumentTranslationReference;

  /** Error message (on failure) */
  error?: string;

  /** Error code for programmatic handling */
  errorCode?: string;
}

/**
 * Checks if a file extension is supported for document translation.
 *
 * @param extension - File extension including the dot (e.g., '.docx')
 * @returns True if the format is supported
 */
export function isSupportedTranslationFormat(extension: string): boolean {
  const ext = extension.toLowerCase();
  return DOCUMENT_TRANSLATION_FORMATS.includes(
    ext as DocumentTranslationFormat,
  );
}

/**
 * Checks if a file extension is supported for glossary files.
 *
 * @param extension - File extension including the dot (e.g., '.csv')
 * @returns True if the format is supported for glossaries
 */
export function isSupportedGlossaryFormat(extension: string): boolean {
  const ext = extension.toLowerCase();
  return GLOSSARY_FORMATS.includes(ext as GlossaryFormat);
}

/**
 * Gets the content type for a document format.
 *
 * @param filename - Filename or extension
 * @returns Content type string or 'application/octet-stream' as fallback
 */
export function getDocumentContentType(filename: string): string {
  const ext = filename.split('.').pop()?.toLowerCase() || '';
  return DOCUMENT_CONTENT_TYPES[ext] || 'application/octet-stream';
}

/**
 * Gets the content type for a glossary format.
 *
 * @param filename - Filename or extension
 * @returns Content type string or 'application/octet-stream' as fallback
 */
export function getGlossaryContentType(filename: string): string {
  const ext = filename.split('.').pop()?.toLowerCase() || '';
  return GLOSSARY_CONTENT_TYPES[ext] || 'application/octet-stream';
}

/**
 * Generates the default output filename for a translated document.
 *
 * @param originalFilename - Original filename
 * @param targetLanguage - Target language code
 * @returns Filename with language suffix (e.g., 'report_es.docx')
 */
export function generateTranslatedFilename(
  originalFilename: string,
  targetLanguage: string,
): string {
  const lastDotIndex = originalFilename.lastIndexOf('.');
  if (lastDotIndex === -1) {
    return `${originalFilename}_${targetLanguage}`;
  }
  const baseName = originalFilename.substring(0, lastDotIndex);
  const extension = originalFilename.substring(lastDotIndex);
  return `${baseName}_${targetLanguage}${extension}`;
}

/**
 * Limit key of the daily page allowance for document translation. Charged
 * by the translate route; read by the UI to show what is left.
 */
export const TRANSLATION_PAGES_LIMIT_KEY = 'feature.translation.pagesPerDay';
