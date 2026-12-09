/**
 * How starting a document translation fails, said the same way to every
 * caller: the translate route maps a code to an HTTP response, a chat tool
 * to a sentence for the model.
 */
import { NextResponse } from 'next/server';

/**
 * Every way {@link DocumentTranslationError} names a failure.
 *
 * | Code                          | Meaning                                              |
 * | ----------------------------- | ---------------------------------------------------- |
 * | `UNAUTHENTICATED`             | The session names no person.                         |
 * | `UNSUPPORTED_FORMAT`          | The file is not a translatable format.               |
 * | `DOCUMENT_TOO_LARGE`          | The file is over MAX_DOCUMENT_SIZE.                  |
 * | `UNSUPPORTED_GLOSSARY_FORMAT` | The glossary is not .csv, .tsv, .xlf or .xliff.      |
 * | `GLOSSARY_TOO_LARGE`          | The glossary is over MAX_GLOSSARY_SIZE.              |
 * | `INVALID_TARGET_LANGUAGE`     | The target language code is not in the catalog.      |
 * | `INVALID_SOURCE_LANGUAGE`     | The source language code is not in the catalog.      |
 * | `QUOTA_EXCEEDED`              | A daily allowance (jobs or pages) is used up.        |
 * | `DECK_REJECTED`               | A presentation could not be made ready (unreadable,  |
 * |                               | protected, or the converter is busy or timed out).   |
 * | `SERVICE_NOT_CONFIGURED`      | The translator or its staging storage is not set up. |
 * | `TRANSLATION_FAILED`          | Anything else while translating or storing.          |
 */
export const DOCUMENT_TRANSLATION_ERROR_CODES = [
  'UNAUTHENTICATED',
  'UNSUPPORTED_FORMAT',
  'DOCUMENT_TOO_LARGE',
  'UNSUPPORTED_GLOSSARY_FORMAT',
  'GLOSSARY_TOO_LARGE',
  'INVALID_TARGET_LANGUAGE',
  'INVALID_SOURCE_LANGUAGE',
  'QUOTA_EXCEEDED',
  'DECK_REJECTED',
  'SERVICE_NOT_CONFIGURED',
  'TRANSLATION_FAILED',
] as const;

export type DocumentTranslationErrorCode =
  (typeof DOCUMENT_TRANSLATION_ERROR_CODES)[number];

/** What a {@link DocumentTranslationError} may carry beside its message. */
export interface DocumentTranslationErrorOptions {
  /** The error underneath, for logs. Never shown to the person. */
  cause?: unknown;
  /**
   * The HTTP response a helper already built for this failure (the limit
   * guard's 403, a deck's 422, 503 or 504). A route returns it as it is, so
   * details and headers such as Retry-After are kept.
   */
  response?: NextResponse;
}

/**
 * A document translation that could not be started.
 *
 * `code` is stable and safe to branch on. `message` is safe to show the
 * person. Whatever the code, every allowance the request had reserved has
 * been given back by the time this is thrown.
 */
export class DocumentTranslationError extends Error {
  readonly code: DocumentTranslationErrorCode;
  /** The error underneath, for logs. */
  readonly cause?: unknown;
  /** A ready HTTP response for this failure, when one exists. */
  readonly response?: NextResponse;

  /**
   * @param code - Which failure this is.
   * @param message - A sentence safe to show the person.
   * @param options - The underlying error and a ready HTTP response.
   */
  constructor(
    code: DocumentTranslationErrorCode,
    message: string,
    options: DocumentTranslationErrorOptions = {},
  ) {
    super(message);
    this.name = 'DocumentTranslationError';
    this.code = code;
    this.cause = options.cause;
    this.response = options.response;
  }
}

/**
 * Whether a value is a {@link DocumentTranslationError}, optionally one of
 * the given codes.
 *
 * @param error - Anything caught.
 * @param codes - When given, the error must carry one of them.
 * @returns True for a matching DocumentTranslationError.
 */
export function isDocumentTranslationError(
  error: unknown,
  ...codes: DocumentTranslationErrorCode[]
): error is DocumentTranslationError {
  if (!(error instanceof DocumentTranslationError)) return false;
  return codes.length === 0 || codes.includes(error.code);
}
