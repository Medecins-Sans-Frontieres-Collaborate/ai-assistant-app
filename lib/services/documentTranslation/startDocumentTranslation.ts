/**
 * Starting a whole-file document translation (Text only), for any server
 * caller: the translate route and chat tools share this one path, so they
 * check, charge and store a translation the same way.
 *
 * Two ways through, chosen by the file's format (requiresAsyncTranslation):
 *
 *  - SYNCHRONOUS (Word, Excel, HTML, text, ...): translated in this call.
 *    The original and the translation are kept in the person's storage and
 *    a finished DocumentTranslationReference is returned.
 *  - BATCH (PDF and presentations): the original is kept in the person's
 *    storage, a copy is staged in the dedicated STAGING account, a batch is
 *    submitted against short-lived staging SAS links, and a job record is
 *    written. A DocumentTranslationPendingReference is returned; the status
 *    route (/api/document-translation/status/{jobId}) finishes the job and
 *    removes the staged copies. The Translator only ever touches the
 *    staging account, never the person's storage.
 *
 * ALLOWANCES. Nothing is reserved until the request is known to be valid.
 * Then `feature.translation.jobsPerDay` is charged one job, and on the
 * batch path `feature.translation.pagesPerDay` is charged the PDF's pages
 * or the deck's slides. Whatever was reserved is given back when the
 * translation does not start, whatever the reason.
 *
 * STOPPING. A caller's `signal` ends the work: the call rejects as soon as
 * it aborts (it does not wait for a request that ignores the signal), and
 * everything reserved is given back. A chat tool uses it to stay inside its
 * time budget, so a translation the model was told had failed is never
 * charged. The one exception is a batch that has been handed to the
 * Translator: from that moment the job runs whether or not anybody follows
 * it, so a stop no longer ends the call. The submit is bounded by its own
 * time limit (BATCH_SUBMIT_TIMEOUT_MS) instead, and the call returns the
 * pending reference with its allowances kept: a job that runs is a job that
 * was started.
 */
import { Session } from 'next-auth';
import { NextRequest, NextResponse } from 'next/server';

import { deckErrorResponse } from '@/lib/services/documentTranslation/deck/deckErrorResponse';
import {
  DECK_SERVICE_EXTENSION,
  PreparedDeck,
  prepareDeck,
} from '@/lib/services/documentTranslation/deck/deckJob';
import {
  DocumentTranslationError,
  DocumentTranslationErrorCode,
} from '@/lib/services/documentTranslation/documentTranslationError';
import { DocumentTranslationService } from '@/lib/services/documentTranslation/documentTranslationService';
import { createTranslationJob } from '@/lib/services/documentTranslation/translationJobStore';
import {
  translationOutputPath,
  translationOutputStorage,
} from '@/lib/services/documentTranslation/translationOutputs';
import { GuardResult, guardLimit } from '@/lib/services/limits/routeGuard';

import { getEnvVariable } from '@/lib/utils/app/env';
import { AzureBlobStorage } from '@/lib/utils/server/blob/blob';
import { countPdfPages } from '@/lib/utils/server/file/fileHandling';
import { sanitizeBlobExtension } from '@/lib/utils/shared/blobPath';
import { fileExtensionOf } from '@/lib/utils/shared/translation/documentMode';

import {
  DocumentTranslationPendingReference,
  DocumentTranslationReference,
  MAX_DOCUMENT_SIZE,
  MAX_GLOSSARY_SIZE,
  TRANSLATION_EXPIRY_DAYS,
  TRANSLATION_PAGES_LIMIT_KEY,
  TRANSLATION_STAGING_CONTAINER,
  generateTranslatedFilename,
  getDocumentContentType,
  isPresentationExtension,
  requiresAsyncTranslation,
} from '@/types/documentTranslation';

import {
  DocumentTranslationLanguage,
  getDocumentTranslationLanguageByCode,
} from '@/lib/constants/documentTranslationLanguages';
import {
  isDocumentTranslatableUpload,
  isGlossaryFile,
} from '@/lib/constants/fileTypes';
import { v4 as uuidv4 } from 'uuid';

/** Limit key of the daily allowance of document translations. */
export const TRANSLATION_JOBS_LIMIT_KEY = 'feature.translation.jobsPerDay';

/**
 * Hours a staging SAS link stays valid. Batch jobs finish in minutes; the
 * margin covers a queue at the Translator.
 */
const STAGING_SAS_HOURS = 4;

/** Staging SAS permissions: the source and glossary are read and listed. */
const STAGING_READ_PERMISSIONS = 'rl';
/** Staging SAS permissions: the target is written and listed. */
const STAGING_WRITE_PERMISSIONS = 'wl';

/** Environment names whose absence means the feature is not set up. */
const CONFIGURATION_VARIABLES: readonly string[] = [
  'AZURE_TRANSLATOR_ENDPOINT',
  'AZURE_BLOB_STORAGE_STAGING_NAME',
];

const BYTES_PER_MEGABYTE = 1024 * 1024;

/**
 * How long the batch submit request may take. It replaces the caller's stop
 * signal for that one request (see STOPPING in the module description) and
 * is short enough to fit a chat tool's margin after its deadline.
 */
export const BATCH_SUBMIT_TIMEOUT_MS = 10_000;

/** A file handed to the service: its bytes and the name that says its type. */
export interface TranslationFileInput {
  data: Buffer;
  /** File name with its extension, as the person knows it. */
  filename: string;
  /**
   * MIME type, when known. Only a fallback for recognising a translatable
   * file whose extension is missing or unusual.
   */
  mimeType?: string | null;
}

/** The folder a Microsoft 365 source came from. */
export interface TranslationM365Source {
  driveId: string;
  parentItemId: string;
}

/** Everything {@link startDocumentTranslation} takes. */
export interface StartDocumentTranslationInput {
  /** The signed-in person; picks their storage region and allowances. */
  session: Session;
  /** The document to translate. */
  document: TranslationFileInput;
  /** Target language code from the document translation catalog (`fr`). */
  targetLanguage: string;
  /** Source language code; detected by the service when left out. */
  sourceLanguage?: string | null;
  /** A glossary file (.csv, .tsv, .xlf, .xliff), at most MAX_GLOSSARY_SIZE. */
  glossary?: Pick<TranslationFileInput, 'data' | 'filename'> | null;
  /**
   * When the bytes came from OneDrive or SharePoint: the folder they came
   * from, kept on the reference so the viewer can offer to save next to it.
   */
  m365Source?: TranslationM365Source;
  /** Presentations: whether speaker notes are translated. Default true. */
  translateNotes?: boolean;
  /** Name for the translated file, instead of `<name>_<language>.<ext>`. */
  customOutputFilename?: string | null;
  /**
   * The HTTP request, when there is one. Warms the group-membership cache
   * so group-scoped allowances apply; without it they resolve from what is
   * already cached.
   */
  request?: NextRequest;
  /**
   * Stops the translation: a deck conversion or a page count that is
   * waiting or running, and the requests to the Translator. Once it aborts
   * the call rejects and every reservation is given back.
   */
  signal?: AbortSignal;
}

/** What {@link startDocumentTranslation} returns. */
export type StartedDocumentTranslation =
  | DocumentTranslationReference
  | DocumentTranslationPendingReference;

/**
 * Whether a started translation is still running (the batch path).
 *
 * @param started - The value {@link startDocumentTranslation} returned.
 * @returns True for a pending reference, whose job the status route finishes.
 */
export function isPendingDocumentTranslation(
  started: StartedDocumentTranslation,
): started is DocumentTranslationPendingReference {
  return 'async' in started && started.async === true;
}

/** A request that passed validation, with what the two paths share. */
interface ValidatedRequest {
  session: Session;
  userId: string;
  document: TranslationFileInput;
  targetLanguage: DocumentTranslationLanguage;
  /** The target code as the caller gave it; it names files and the job. */
  targetLanguageCode: string;
  sourceLanguage?: string;
  glossary?: Pick<TranslationFileInput, 'data' | 'filename'>;
  m365Source?: TranslationM365Source;
  translateNotes: boolean;
  customOutputFilename?: string;
  request?: NextRequest;
  signal?: AbortSignal;
}

/**
 * The allowances reserved for one request, to hand back if the translation
 * does not start.
 *
 * Once released it stays released: a reservation that arrives afterwards
 * (work that was still running when the request was stopped) is given back
 * at once instead of being kept by nobody.
 */
class Reservations {
  private readonly rollbacks: Array<() => Promise<void>> = [];
  private released = false;

  /** Keeps a reservation's rollback, or runs it when already released. */
  add(rollback: (() => Promise<void>) | undefined): void {
    if (!rollback) return;
    if (this.released) {
      void rollback().catch(() => undefined);
      return;
    }
    this.rollbacks.push(rollback);
  }

  /** Gives everything back. A rollback that fails does not stop the others. */
  async release(): Promise<void> {
    this.released = true;
    await Promise.allSettled(this.rollbacks.map((undo) => undo()));
  }
}

/**
 * Whether a batch has been handed to the Translator. Set by the batch path
 * just before it submits; read when a stop arrives, to tell work that can
 * still be abandoned for free from a job that will run regardless.
 */
interface BatchHandOff {
  submitted: boolean;
}

/**
 * Waits for work, but no longer than a signal allows.
 *
 * @param work - The translation in progress.
 * @param signal - The caller's stop signal, when there is one.
 * @param handOff - The batch hand-off of this request. Once it is
 *   submitted, a stop is ignored and the work's own outcome stands.
 * @returns What the work resolved with.
 * @throws The signal's reason as soon as it aborts, even when the work
 *   never settles; otherwise whatever the work rejected with. Work that is
 *   abandoned this way keeps running to its own end; its late failure is
 *   swallowed and its late success is logged.
 */
function unlessAborted<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
  handOff: BatchHandOff,
): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const stop = (): void => {
      // The job is at the Translator: it settles on its own, bounded by
      // the submit's time limit, and its outcome is the call's outcome.
      if (handOff.submitted) return;
      work.then(
        () =>
          console.warn(
            '[DocumentTranslation] A translation finished after it was stopped; its allowances were given back.',
          ),
        () => undefined,
      );
      reject(signal.reason);
    };
    if (signal.aborted) {
      stop();
      return;
    }
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', stop);
    });
  });
}

/** A size in whole megabytes, for a message. */
function megabytes(bytes: number): string {
  return `${bytes / BYTES_PER_MEGABYTE}MB`;
}

/**
 * Checks everything that can be checked without spending anything: the
 * person, the format, both sizes and both language codes.
 *
 * @throws DocumentTranslationError naming the first check that failed.
 */
function validateRequest(
  input: StartDocumentTranslationInput,
): ValidatedRequest {
  const { session, document, glossary } = input;
  const userId = session.user?.id;
  if (!userId) {
    throw new DocumentTranslationError(
      'UNAUTHENTICATED',
      'Sign in to translate a document.',
    );
  }
  if (!isDocumentTranslatableUpload(document.filename, document.mimeType)) {
    throw new DocumentTranslationError(
      'UNSUPPORTED_FORMAT',
      'Unsupported document format. Supported formats: .txt, .html, .docx, .xlsx, .pptx, .pdf, .msg, .xliff, .csv, .tsv, .mhtml',
    );
  }
  if (document.data.length > MAX_DOCUMENT_SIZE) {
    throw new DocumentTranslationError(
      'DOCUMENT_TOO_LARGE',
      `Document size exceeds maximum allowed size (${megabytes(MAX_DOCUMENT_SIZE)}).`,
    );
  }
  if (glossary) {
    if (!isGlossaryFile(glossary.filename)) {
      throw new DocumentTranslationError(
        'UNSUPPORTED_GLOSSARY_FORMAT',
        'Unsupported glossary format. Supported formats: .csv, .tsv, .xlf, .xliff',
      );
    }
    if (glossary.data.length > MAX_GLOSSARY_SIZE) {
      throw new DocumentTranslationError(
        'GLOSSARY_TOO_LARGE',
        `Glossary file size exceeds maximum allowed size (${megabytes(MAX_GLOSSARY_SIZE)}).`,
      );
    }
  }
  const targetLanguage = getDocumentTranslationLanguageByCode(
    input.targetLanguage,
  );
  if (!targetLanguage) {
    throw new DocumentTranslationError(
      'INVALID_TARGET_LANGUAGE',
      `Invalid target language code: ${input.targetLanguage}`,
    );
  }
  const sourceLanguage = input.sourceLanguage || undefined;
  if (sourceLanguage && !getDocumentTranslationLanguageByCode(sourceLanguage)) {
    throw new DocumentTranslationError(
      'INVALID_SOURCE_LANGUAGE',
      `Invalid source language code: ${sourceLanguage}`,
    );
  }
  return {
    session,
    userId,
    document,
    targetLanguage,
    targetLanguageCode: input.targetLanguage,
    sourceLanguage,
    glossary: glossary ?? undefined,
    m365Source: input.m365Source,
    translateNotes: input.translateNotes ?? true,
    customOutputFilename: input.customOutputFilename || undefined,
    request: input.request,
    signal: input.signal,
  };
}

/** The `error` sentence of a JSON error response, when it has one. */
async function responseMessage(
  response: NextResponse,
): Promise<string | undefined> {
  try {
    const body: unknown = await response.clone().json();
    const message = (body as { error?: unknown } | null)?.error;
    return typeof message === 'string' && message ? message : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The typed error for a failure a helper already answered over HTTP.
 *
 * @param code - Which failure it is.
 * @param response - The helper's response, kept on the error.
 * @param fallback - The message when the response carries none.
 * @param cause - The error underneath, when there is one.
 */
async function errorFromResponse(
  code: DocumentTranslationErrorCode,
  response: NextResponse,
  fallback: string,
  cause?: unknown,
): Promise<DocumentTranslationError> {
  return new DocumentTranslationError(
    code,
    (await responseMessage(response)) ?? fallback,
    { response, cause },
  );
}

/** Throws QUOTA_EXCEEDED when a guard refused the request. */
async function requireAllowance(guard: GuardResult): Promise<void> {
  if (guard.allowed || !guard.response) return;
  throw await errorFromResponse(
    'QUOTA_EXCEEDED',
    guard.response,
    'The daily allowance for document translation is used up.',
  );
}

/**
 * Reserves a PDF's pages against the daily page allowance.
 *
 * Fails open when the page count cannot be read: a file the counter cannot
 * parse is rejected by the translator anyway, and a cost control must not
 * turn a counting fault into a feature outage (same stance as guardLimit).
 */
async function reservePdfPages(
  request: ValidatedRequest,
): Promise<GuardResult> {
  let pageCount: number;
  try {
    pageCount = await countPdfPages(request.document.data, {
      signal: request.signal,
    });
  } catch (error) {
    console.warn(
      '[DocumentTranslation] Could not count pages; page allowance not charged:',
      error instanceof Error ? error.message : error,
    );
    return { allowed: true };
  }
  return guardLimit(request.session, TRANSLATION_PAGES_LIMIT_KEY, {
    req: request.request,
    amount: pageCount,
  });
}

/**
 * Makes a presentation ready for the service: checked, a .ppt converted,
 * its slides counted and a plain .pptx copy made.
 *
 * @throws DocumentTranslationError `DECK_REJECTED` when it cannot be read
 *   or converted; any other error as it is.
 */
async function prepareDeckOrReject(
  request: ValidatedRequest,
): Promise<PreparedDeck> {
  try {
    return await prepareDeck(
      request.document.data,
      request.document.filename,
      request.signal,
    );
  } catch (error) {
    const response = deckErrorResponse(error);
    if (!response) throw error;
    throw await errorFromResponse(
      'DECK_REJECTED',
      response,
      'This presentation cannot be read.',
      error,
    );
  }
}

/** The scratch store the Translator can reach, in the person's region. */
function translationStagingStorage(
  user: NonNullable<Session['user']>,
): AzureBlobStorage {
  return new AzureBlobStorage(
    getEnvVariable({ name: 'AZURE_BLOB_STORAGE_STAGING_NAME', user }),
    TRANSLATION_STAGING_CONTAINER,
    user,
  );
}

/** Where a job's original is downloaded from. */
function originalFileUrl(
  jobId: string,
  filename: string,
  extension: string,
): string {
  return `/api/document-translation/content/${jobId}?filename=${encodeURIComponent(filename)}&ext=${extension}&original=true`;
}

/** Blob headers that make a stored file download under its own name. */
function downloadHeaders(
  contentType: string,
  filename: string,
): { blobContentType: string; blobContentDisposition: string } {
  return {
    blobContentType: contentType,
    blobContentDisposition: `attachment; filename="${encodeURIComponent(filename)}"`,
  };
}

/**
 * Stages a glossary next to the source and signs a read link to it.
 *
 * @returns The link and the format name the batch API is told.
 */
async function stageGlossary(
  staging: AzureBlobStorage,
  request: ValidatedRequest,
  jobId: string,
): Promise<{ glossaryUrl?: string; glossaryFormat?: string }> {
  const { glossary } = request;
  if (!glossary) return {};
  const extension = sanitizeBlobExtension(
    glossary.filename.split('.').pop(),
    'csv',
  );
  const blobPath = `${request.userId}/translations/${jobId}_glossary.${extension}`;
  await staging.upload(blobPath, glossary.data, {});
  const glossaryUrl = await staging.generateContainerScopedSasUrl(
    blobPath,
    STAGING_SAS_HOURS,
    STAGING_READ_PERMISSIONS,
  );
  return { glossaryUrl, glossaryFormat: extension };
}

/**
 * The batch path: reserves pages, stores and stages the original, submits
 * the batch and writes the job record.
 *
 * @param reservations - The request's reservations; the page reservation
 *   is added to it.
 * @param handOff - Marked as submitted just before the batch goes to the
 *   Translator, after which the caller's stop signal is no longer read.
 * @returns The pending reference the caller polls the status route with.
 */
async function submitBatch(
  request: ValidatedRequest,
  reservations: Reservations,
  handOff: BatchHandOff,
): Promise<DocumentTranslationPendingReference> {
  const { document, session, userId, targetLanguageCode } = request;
  // A deck is made ready first: its slide count is what is charged.
  const deck = isPresentationExtension(fileExtensionOf(document.filename))
    ? await prepareDeckOrReject(request)
    : undefined;

  // Pages per day (a slide counts as a page). Only the batch path has a
  // count that is cheap to read before translating.
  const pagesGuard = deck
    ? await guardLimit(session, TRANSLATION_PAGES_LIMIT_KEY, {
        req: request.request,
        amount: deck.slides,
      })
    : await reservePdfPages(request);
  await requireAllowance(pagesGuard);
  reservations.add(pagesGuard.rollback);
  request.signal?.throwIfAborted();

  const jobId = uuidv4();
  const fileExtension = deck
    ? deck.extension
    : sanitizeBlobExtension(document.filename.split('.').pop(), 'pdf');
  // What the service reads and writes: the deck's .pptx copy, or the file
  // itself.
  const serviceExtension = deck ? DECK_SERVICE_EXTENSION : fileExtension;
  const sourceName = deck ? deck.filename : document.filename;
  const keptOriginal = deck ? deck.base : document.data;
  const sentOriginal = deck ? deck.serviceCopy : document.data;
  const translatedFilename =
    request.customOutputFilename ||
    generateTranslatedFilename(sourceName, targetLanguageCode);

  const userStorage = translationOutputStorage(session.user!);
  // Scratch storage the Translator can reach (SAS-gated, auto-purged by a
  // 1-day lifecycle rule). Per-region like user storage, so EU documents
  // stage in the EU account.
  const staging = translationStagingStorage(session.user!);

  const stagedOriginalPath = translationOutputPath(
    userId,
    jobId,
    serviceExtension,
    true,
  );
  const stagedTargetPath = translationOutputPath(
    userId,
    jobId,
    serviceExtension,
    false,
  );
  // The person's own copy serves the original-file download at once.
  await userStorage.upload(
    translationOutputPath(userId, jobId, fileExtension, true),
    keptOriginal,
    {
      blobHTTPHeaders: downloadHeaders(
        getDocumentContentType(sourceName),
        sourceName,
      ),
    },
  );
  // The staging copy is what the Translator reads.
  await staging.upload(stagedOriginalPath, sentOriginal, {
    blobHTTPHeaders: {
      blobContentType: getDocumentContentType(`x.${serviceExtension}`),
    },
  });
  const { glossaryUrl, glossaryFormat } = await stageGlossary(
    staging,
    request,
    jobId,
  );

  // Container-scoped SAS on staging blob URLs: the exact shape Document
  // Translation requires (its target validation needs `list`, which a blob
  // SAS cannot carry). The target does not exist yet; Azure writes it on
  // completion and the status route copies it into the person's storage.
  const sourceUrl = await staging.generateContainerScopedSasUrl(
    stagedOriginalPath,
    STAGING_SAS_HOURS,
    STAGING_READ_PERMISSIONS,
  );
  const targetUrl = await staging.generateContainerScopedSasUrl(
    stagedTargetPath,
    STAGING_SAS_HOURS,
    STAGING_WRITE_PERMISSIONS,
  );

  // Last point at which stopping costs nothing: once submitted, the batch
  // runs at the Translator whether or not anybody follows it. A stop that
  // arrived mid-request could not tell an accepted batch from a refused
  // one, so the submit runs to its own time limit instead of the caller's
  // signal, and what follows it is not interrupted.
  request.signal?.throwIfAborted();
  handOff.submitted = true;
  const operationId =
    await new DocumentTranslationService().submitBatchTranslation({
      sourceUrl,
      targetUrl,
      targetLanguage: targetLanguageCode,
      sourceLanguage: request.sourceLanguage,
      glossaryUrl,
      glossaryFormat,
      signal: AbortSignal.timeout(BATCH_SUBMIT_TIMEOUT_MS),
    });

  await createTranslationJob(userStorage, {
    jobId,
    userId,
    operationId,
    filename: sourceName,
    translatedFilename,
    ext: fileExtension,
    targetLanguage: targetLanguageCode,
    createdAt: Date.now(),
    ...(request.m365Source && { m365Source: request.m365Source }),
    ...(deck && {
      serviceExt: serviceExtension,
      translateNotes: request.translateNotes,
      ...(deck.convertedFrom && { convertedFrom: deck.convertedFrom }),
    }),
  });

  console.log(
    `[DocumentTranslation] Batch job submitted: job=${jobId} operation=${operationId}`,
  );

  return {
    async: true,
    jobId,
    originalFilename: sourceName,
    originalFileUrl: originalFileUrl(jobId, sourceName, fileExtension),
    translatedFilename,
    targetLanguage: targetLanguageCode,
    targetLanguageName: request.targetLanguage.englishName,
    fileExtension,
    submittedAt: new Date().toISOString(),
  };
}

/**
 * The synchronous path: translates in this call, then keeps the original
 * and the translation in the person's storage.
 *
 * @returns The finished reference.
 */
async function translateNow(
  request: ValidatedRequest,
): Promise<DocumentTranslationReference> {
  const { document, session, userId, targetLanguageCode, glossary } = request;
  const translated = await new DocumentTranslationService().translateDocument(
    document.data,
    document.filename,
    {
      targetLanguage: targetLanguageCode,
      sourceLanguage: request.sourceLanguage,
      signal: request.signal,
    },
    glossary?.data,
    glossary?.filename,
  );
  // Stopped while the service answered: nothing is stored for a caller
  // that has already been told the translation did not happen.
  request.signal?.throwIfAborted();

  const jobId = uuidv4();
  const fileExtension = sanitizeBlobExtension(
    document.filename.split('.').pop(),
    'txt',
  );
  const translatedFilename =
    request.customOutputFilename ||
    generateTranslatedFilename(document.filename, targetLanguageCode);

  const storage = translationOutputStorage(session.user!);
  const contentType = getDocumentContentType(document.filename);
  const originalBlobPath = translationOutputPath(
    userId,
    jobId,
    fileExtension,
    true,
  );
  const blobPath = translationOutputPath(userId, jobId, fileExtension, false);
  await storage.upload(originalBlobPath, document.data, {
    blobHTTPHeaders: downloadHeaders(contentType, document.filename),
  });
  await storage.upload(blobPath, translated, {
    blobHTTPHeaders: downloadHeaders(contentType, translatedFilename),
  });

  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + TRANSLATION_EXPIRY_DAYS);

  console.log(
    `[DocumentTranslation] Stored translation for job ${jobId}: original=${originalBlobPath}, translated=${blobPath}`,
  );

  return {
    originalFilename: document.filename,
    originalFileUrl: originalFileUrl(jobId, document.filename, fileExtension),
    translatedFilename,
    jobId,
    blobPath,
    expiresAt: expiresAt.toISOString(),
    targetLanguage: targetLanguageCode,
    targetLanguageName: request.targetLanguage.englishName,
    fileExtension,
    ...(request.m365Source && { m365Source: request.m365Source }),
  };
}

/**
 * The typed error for a failure nothing more specific explains.
 *
 * A missing translator endpoint or staging account is told apart, so the
 * person is sent to their administrator instead of being asked to retry.
 */
function failureFrom(error: unknown): DocumentTranslationError {
  const detail = error instanceof Error ? error.message : String(error);
  const notConfigured = CONFIGURATION_VARIABLES.some((name) =>
    detail.includes(name),
  );
  return notConfigured
    ? new DocumentTranslationError(
        'SERVICE_NOT_CONFIGURED',
        'Document translation service is not configured. Please contact your administrator.',
        { cause: error },
      )
    : new DocumentTranslationError(
        'TRANSLATION_FAILED',
        'The document could not be translated. Please try again.',
        { cause: error },
      );
}

/**
 * Starts translating a whole document, keeping its layout.
 *
 * Checks the request, charges the daily allowances, then either translates
 * the file in this call (most formats) or submits a batch job (PDF and
 * presentations). See the module description for both paths.
 *
 * @param input - The session, the file and the languages; see
 *   {@link StartDocumentTranslationInput}.
 * @returns A DocumentTranslationReference when the translation is finished
 *   (download it from the content route), or a
 *   DocumentTranslationPendingReference when a batch job was submitted
 *   (poll the status route with its `jobId`). Tell them apart with
 *   {@link isPendingDocumentTranslation}.
 * @throws DocumentTranslationError always, never another error. Its `code`
 *   is one of DOCUMENT_TRANSLATION_ERROR_CODES and its `message` is safe to
 *   show. Every allowance reserved for the request has been given back.
 *   When `input.signal` aborts, it rejects at once with `TRANSLATION_FAILED`
 *   whose `cause` is the signal's reason, unless a batch was already
 *   handed to the Translator: that call resolves with its pending
 *   reference.
 *
 * @example
 * const started = await startDocumentTranslation({
 *   session,
 *   document: { data: bytes, filename: 'report.docx' },
 *   targetLanguage: 'fr',
 * });
 * if (isPendingDocumentTranslation(started)) {
 *   // PDF or presentation: poll /api/document-translation/status/<jobId>
 * }
 */
export async function startDocumentTranslation(
  input: StartDocumentTranslationInput,
): Promise<StartedDocumentTranslation> {
  // Validation comes first: a request refused for what it is must not
  // consume anything.
  const request = validateRequest(input);

  // Reservations to hand back if the translation then does not start.
  const reservations = new Reservations();
  try {
    request.signal?.throwIfAborted();
    const jobsGuard = await guardLimit(
      request.session,
      TRANSLATION_JOBS_LIMIT_KEY,
      { req: request.request },
    );
    await requireAllowance(jobsGuard);
    reservations.add(jobsGuard.rollback);

    const handOff: BatchHandOff = { submitted: false };
    return await unlessAborted<StartedDocumentTranslation>(
      requiresAsyncTranslation(request.document.filename)
        ? submitBatch(request, reservations, handOff)
        : translateNow(request),
      request.signal,
      handOff,
    );
  } catch (error) {
    await reservations.release();
    throw error instanceof DocumentTranslationError
      ? error
      : failureFrom(error);
  }
}
