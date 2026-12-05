/**
 * Document Translation Endpoint
 *
 * Translates a document using Azure Document Translation API and stores
 * the result in blob storage for download.
 *
 * POST /api/document-translation/translate
 * Content-Type: multipart/form-data
 * Body:
 *   - document: File (required unless driveId+itemId) - The document to translate
 *   - driveId + itemId: string (optional) - OneDrive/SharePoint source instead
 *     of `document`; the server fetches the bytes with the caller's delegated
 *     Graph token and everything downstream is identical to an upload. The
 *     Translator still only ever sees the staging account.
 *   - targetLanguage: string (required) - Target language code (e.g., 'es', 'fr')
 *   - sourceLanguage: string (optional) - Source language code (auto-detect if omitted)
 *   - glossary: File (optional) - Glossary file (CSV, TSV, or XLIFF)
 *   - customOutputFilename: string (optional) - Custom filename for output
 *
 * Returns: DocumentTranslationReference on success
 */
import { NextRequest, NextResponse } from 'next/server';

import {
  DocumentTranslationError,
  isDocumentTranslationError,
} from '@/lib/services/documentTranslation/documentTranslationError';
import {
  TranslationFileInput,
  TranslationM365Source,
  isPendingDocumentTranslation,
  startDocumentTranslation,
} from '@/lib/services/documentTranslation/startDocumentTranslation';
import { isValidGraphId } from '@/lib/services/m365/graphApi';
import {
  fetchDriveItemBuffer,
  m365ImportErrorResponse,
} from '@/lib/services/m365/m365ImportService';

import {
  badRequestResponse,
  errorResponse,
  payloadTooLargeResponse,
  successResponse,
  unauthorizedResponse,
} from '@/lib/utils/server/api/apiResponse';
import { createApiLoggingContext } from '@/lib/utils/server/observability';

import {
  MAX_DOCUMENT_SIZE,
  MAX_GLOSSARY_SIZE,
} from '@/types/documentTranslation';

import { auth } from '@/auth';

// A .ppt is converted first, which can wait for a free slot in the render
// queue (lib/services/documents/render); the same bound as the formatted
// pipeline's route.
export const maxDuration = 300;

const BYTES_PER_MEGABYTE = 1024 * 1024;

/**
 * A multipart entry as the service takes a file. A text field sent under a
 * file's name has no file name, so the service refuses it as an unsupported
 * format.
 */
async function fileInput(entry: File | string): Promise<TranslationFileInput> {
  if (typeof entry === 'string') {
    return { data: Buffer.from(entry), filename: '' };
  }
  return {
    data: Buffer.from(await entry.arrayBuffer()),
    filename: entry.name,
    mimeType: entry.type,
  };
}

/**
 * The HTTP answer for a translation the service refused to start (every
 * code except the two service failures, which POST logs and answers).
 *
 * | Code                                        | Status | Body code           |
 * | ------------------------------------------- | ------ | ------------------- |
 * | QUOTA_EXCEEDED                              | 403    | the limit guard's   |
 * | DECK_REJECTED                               | 422, 503, 504 | the deck's   |
 * | DOCUMENT_TOO_LARGE, GLOSSARY_TOO_LARGE      | 413    | PAYLOAD_TOO_LARGE   |
 * | UNAUTHENTICATED                             | 401    |                     |
 * | UNSUPPORTED_*, INVALID_*_LANGUAGE           | 400    | BAD_REQUEST (the service's code in `details`) |
 */
function refusalResponse(error: DocumentTranslationError): NextResponse {
  // The limit guard and the deck helpers already built their answer.
  if (error.response) return error.response;
  switch (error.code) {
    case 'UNAUTHENTICATED':
      return unauthorizedResponse();
    case 'DOCUMENT_TOO_LARGE':
      return payloadTooLargeResponse(
        `${MAX_DOCUMENT_SIZE / BYTES_PER_MEGABYTE}MB`,
        'Document size exceeds maximum allowed size.',
      );
    case 'GLOSSARY_TOO_LARGE':
      return payloadTooLargeResponse(
        `${MAX_GLOSSARY_SIZE / BYTES_PER_MEGABYTE}MB`,
        'Glossary file size exceeds maximum allowed size.',
      );
    case 'QUOTA_EXCEEDED':
      return errorResponse(error.message, 403, undefined, error.code);
    case 'DECK_REJECTED':
      return errorResponse(error.message, 422, undefined, error.code);
    default:
      return badRequestResponse(error.message, error.code);
  }
}

/**
 * Translates an uploaded or Microsoft 365 document.
 *
 * Parses the multipart body (or fetches the OneDrive/SharePoint item), then
 * hands everything to startDocumentTranslation, which validates, charges
 * the daily allowances and translates or submits the batch.
 *
 * @returns 200 with a DocumentTranslationReference (synchronous formats),
 *   202 with a DocumentTranslationPendingReference (PDF and presentations),
 *   or an error response: see refusalResponse, plus 500
 *   `SERVICE_NOT_CONFIGURED` and 500 `TRANSLATION_FAILED`.
 */
export async function POST(request: NextRequest) {
  const ctx = createApiLoggingContext();

  // Verify authentication
  const session = await auth();
  if (!session?.user?.id) {
    return unauthorizedResponse();
  }

  let formData: FormData;
  try {
    formData = await request.formData();
  } catch {
    return badRequestResponse(
      'Invalid form data. Expected multipart/form-data.',
      'INVALID_FORM_DATA',
    );
  }

  // Extract form fields
  let document = formData.get('document') as File | null;
  const targetLanguage = formData.get('targetLanguage') as string | null;
  const sourceLanguage = formData.get('sourceLanguage') as string | null;
  const glossary = formData.get('glossary') as File | null;
  const customOutputFilename = formData.get('customOutputFilename') as
    | string
    | null;
  // Presentations: speaker notes are translated unless this says 'false'.
  const translateNotes = formData.get('translateNotes') !== 'false';
  const driveId = formData.get('driveId');
  const itemId = formData.get('itemId');

  // M365 source: fetch the bytes server-side and continue exactly as if
  // they had been uploaded. Provenance (the source's folder) is kept so the
  // viewer can offer "save next to original".
  let m365Source: TranslationM365Source | undefined;
  if (!document && typeof driveId === 'string' && typeof itemId === 'string') {
    if (!isValidGraphId(driveId) || !isValidGraphId(itemId)) {
      return badRequestResponse('Invalid driveId or itemId');
    }
    try {
      const fetched = await fetchDriveItemBuffer(
        request,
        { driveId, itemId },
        { maxBytes: MAX_DOCUMENT_SIZE },
      );
      document = new File([new Uint8Array(fetched.data)], fetched.name, {
        type: fetched.mimeType,
      });
      if (fetched.parentFolder) {
        m365Source = {
          driveId: fetched.parentFolder.driveId,
          parentItemId: fetched.parentFolder.itemId,
        };
      }
    } catch (error) {
      return m365ImportErrorResponse(error);
    }
  }

  // Validate required fields
  if (!document) {
    return badRequestResponse('Document file is required.', 'MISSING_DOCUMENT');
  }

  if (!targetLanguage) {
    return badRequestResponse(
      'Target language is required.',
      'MISSING_TARGET_LANGUAGE',
    );
  }

  try {
    const started = await startDocumentTranslation({
      session,
      document: await fileInput(document),
      targetLanguage,
      sourceLanguage,
      glossary: glossary ? await fileInput(glossary) : undefined,
      m365Source,
      translateNotes,
      customOutputFilename,
      request,
      signal: request.signal,
    });

    // A batch job (PDF, presentations): the client polls the status route.
    if (isPendingDocumentTranslation(started)) {
      return successResponse(started, undefined, 202);
    }

    void ctx.logger.logTranslationSuccess({
      user: session.user,
      sourceLanguage: sourceLanguage || undefined,
      targetLanguage,
      contentLength: document.size,
      isDocumentTranslation: true,
      duration: ctx.timer.elapsed(),
    });

    return successResponse(started);
  } catch (error) {
    const serviceFailure = isDocumentTranslationError(
      error,
      'SERVICE_NOT_CONFIGURED',
      'TRANSLATION_FAILED',
    );
    if (isDocumentTranslationError(error) && !serviceFailure) {
      return refusalResponse(error);
    }

    // The service wraps what went wrong; the wrapped error is what is
    // logged and reported.
    const cause = serviceFailure ? (error.cause ?? error) : error;
    const notConfigured = isDocumentTranslationError(
      error,
      'SERVICE_NOT_CONFIGURED',
    );
    const errorMessage = ctx.getErrorMessage(cause);
    // Full error object server-side: Azure SDK errors hide the useful
    // parts (code, statusCode, request URL) outside .message.
    console.error('[DocumentTranslation] Translation failed:', cause);

    void ctx.logger.logTranslationError({
      user: session.user,
      sourceLanguage: sourceLanguage || undefined,
      targetLanguage: targetLanguage || undefined,
      contentLength: document?.size,
      isDocumentTranslation: true,
      errorCode: notConfigured
        ? 'SERVICE_NOT_CONFIGURED'
        : 'TRANSLATION_FAILED',
      errorMessage,
    });

    if (notConfigured) {
      return errorResponse(
        error.message,
        500,
        undefined,
        'SERVICE_NOT_CONFIGURED',
      );
    }

    return errorResponse(
      `Document translation failed: ${errorMessage}`,
      500,
      undefined,
      'TRANSLATION_FAILED',
    );
  }
}
