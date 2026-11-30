/**
 * What the chat says when an attached document cannot be read.
 *
 * One unreadable attachment must not cost the user the whole turn: the
 * files that were read still answer the question. So a document's failure
 * is recorded here as a reason (never the raw error, which holds temp
 * paths and tool output) and the turn carries on, telling the model which
 * file is missing and why. Only a turn whose documents ALL failed stops,
 * with a message that names each file and what to do about it.
 */

/** Why a document could not be read, as the user needs to know it. */
export const DOCUMENT_FAILURE_REASONS = [
  'protected',
  'wrong-format',
  'busy',
  'timeout',
  'unreadable',
] as const;

export type DocumentFailureReason = (typeof DOCUMENT_FAILURE_REASONS)[number];

/** A document the turn could not read. */
export interface FailedDocument {
  filename: string;
  reason: DocumentFailureReason;
}

/**
 * Error codes the converters raise, by the reason each stands for. The
 * codes are the converters' own (libreOfficeInputs.ts, renderQueue.ts,
 * libreOfficeProcess.ts).
 */
const REASON_BY_CODE: Readonly<Record<string, DocumentFailureReason>> = {
  DOCUMENT_PROTECTED: 'protected',
  DOCUMENT_UNREADABLE: 'wrong-format',
  RENDER_BUSY: 'busy',
  RENDER_TIMEOUT: 'timeout',
};

/** What each reason means and what to do, completing "<file>: ...". */
const REASON_TEXT: Readonly<Record<DocumentFailureReason, string>> = {
  protected:
    'it is password protected or encrypted (a sensitivity label does this too). Remove the protection, or save an unprotected copy, and upload it again.',
  'wrong-format':
    'its contents do not match its file type. Open it and save it again in the format its name says, then upload it again.',
  busy: 'the document converter was busy. Send the message again in a moment.',
  timeout:
    'reading it took too long. Try a smaller file, or split it and upload the parts.',
  unreadable:
    'it could not be opened. It may be damaged; open it and save a new copy, or upload it in another format such as PDF.',
};

/**
 * The reason behind a document extraction error.
 *
 * @param error - What the extraction threw.
 * @returns The converter's own reason when it gave a code, `timeout` for a
 *   converter process that was killed for running too long, else
 *   `unreadable`.
 */
export function documentFailureReason(error: unknown): DocumentFailureReason {
  if (typeof error !== 'object' || error === null) return 'unreadable';
  const { code, killed } = error as { code?: unknown; killed?: unknown };
  if (typeof code === 'string' && REASON_BY_CODE[code]) {
    return REASON_BY_CODE[code];
  }
  // execFile kills a converter that outlives its timeout.
  if (killed === true) return 'timeout';
  return 'unreadable';
}

/** One line per failed document: "- name: why, and what to do." */
function failureLines(failed: readonly FailedDocument[]): string {
  return failed
    .map(({ filename, reason }) => `- ${filename}: ${REASON_TEXT[reason]}`)
    .join('\n');
}

/**
 * The note that tells the model which attachments it does not have, so it
 * answers from the others and tells the user, instead of guessing at the
 * missing file's contents.
 *
 * @returns The note, or undefined when nothing failed.
 */
export function failedDocumentsNote(
  failed: readonly FailedDocument[],
): string | undefined {
  if (failed.length === 0) return undefined;
  return (
    'Note: the text of these attached files could not be read, so it is NOT in this conversation:\n' +
    `${failureLines(failed)}\n` +
    'Do not guess at their contents. Answer from the other files, and tell the user plainly which file could not be read and what they can do about it.'
  );
}

/**
 * The reply for a turn in which no attached document could be read.
 *
 * @param failed - The documents that failed; never empty.
 */
export function failedDocumentsMessage(
  failed: readonly FailedDocument[],
): string {
  const lead =
    failed.length === 1
      ? 'The attached file could not be read:'
      : 'None of the attached files could be read:';
  return `${lead}\n\n${failureLines(failed)}`;
}

/**
 * Raised when every document attached to a turn failed, so there is
 * nothing to answer from. Carries the failures for the reply.
 */
export class DocumentsUnreadableError extends Error {
  constructor(readonly failed: readonly FailedDocument[]) {
    super(
      `No attached file could be read (${failed
        .map(({ filename, reason }) => `${filename}: ${reason}`)
        .join('; ')})`,
    );
    this.name = 'DocumentsUnreadableError';
  }
}
