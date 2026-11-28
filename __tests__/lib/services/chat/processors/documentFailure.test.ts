import {
  DOCUMENT_FAILURE_REASONS,
  DocumentsUnreadableError,
  documentFailureReason,
  failedDocumentsMessage,
  failedDocumentsNote,
} from '@/lib/services/chat/processors/documentFailure';
import { DocumentSignatureError } from '@/lib/services/documents/render/libreOfficeInputs';
import { RenderBusyError } from '@/lib/services/documents/render/renderQueue';

import { describe, expect, it } from 'vitest';

/** What a document's failure is called, and what the chat says about it. */

describe('documentFailureReason', () => {
  it('takes the reason the converter gave', () => {
    expect(
      documentFailureReason(new DocumentSignatureError('docx', 'cfb')),
    ).toBe('protected');
    expect(
      documentFailureReason(new DocumentSignatureError('docx', 'pdf')),
    ).toBe('wrong-format');
    expect(documentFailureReason(new RenderBusyError(3))).toBe('busy');
    expect(documentFailureReason({ code: 'RENDER_TIMEOUT' })).toBe('timeout');
  });

  it('calls a converter killed for running too long a timeout', () => {
    expect(
      documentFailureReason(Object.assign(new Error('x'), { killed: true })),
    ).toBe('timeout');
  });

  it('calls everything else unreadable, whatever its shape', () => {
    for (const error of [
      new Error('Command failed: pandoc /tmp/x.docx'),
      { code: 63 },
      { code: 'ENOENT' },
      'text',
      null,
      undefined,
    ]) {
      expect(documentFailureReason(error)).toBe('unreadable');
    }
  });
});

describe('what the chat says', () => {
  it('has words for every reason, and never the raw error', () => {
    for (const reason of DOCUMENT_FAILURE_REASONS) {
      const note = failedDocumentsNote([{ filename: 'plan.docx', reason }]);
      expect(note).toMatch(/- plan\.docx: \S/);
      expect(note).not.toContain('undefined');
    }
  });

  it('gives the model no note when every file was read', () => {
    expect(failedDocumentsNote([])).toBeUndefined();
  });

  it('names each file and its reason to the user', () => {
    const one = failedDocumentsMessage([
      { filename: 'locked.docx', reason: 'protected' },
    ]);
    expect(one).toMatch(/^The attached file could not be read:/);
    expect(one).toContain('- locked.docx: it is password protected');

    const two = failedDocumentsMessage([
      { filename: 'locked.docx', reason: 'protected' },
      { filename: 'old.docx', reason: 'wrong-format' },
    ]);
    expect(two).toMatch(/^None of the attached files could be read:/);
    expect(two).toContain('- old.docx: its contents do not match');
  });

  it('keeps the failures on the error for the reply', () => {
    const failed = [{ filename: 'a.docx', reason: 'unreadable' as const }];
    const error = new DocumentsUnreadableError(failed);
    expect(error.failed).toEqual(failed);
    expect(error.message).toContain('a.docx: unreadable');
  });
});
