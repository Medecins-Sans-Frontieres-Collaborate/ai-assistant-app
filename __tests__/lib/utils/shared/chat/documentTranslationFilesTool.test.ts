/**
 * The shared reading of a Microsoft 365 file translation (`files_translate`)
 * and of a translation's outcome: what the consent card shows, what the
 * tool summary says, and how a stored record is replaced when a job ends.
 */
import { M365_TOOL_SPECS } from '@/lib/services/m365/tools/toolCatalog';

import {
  FILES_TRANSLATE_TOOL,
  describeStartedTranslation,
  documentTranslationsOf,
  isFilesTranslateCall,
  parseFilesTranslateArguments,
  settleDocumentTranslation,
} from '@/lib/utils/shared/chat/documentTranslationToolCalls';

import type { ConversationEntry, ToolCallRecord } from '@/types/chat';
import type {
  DocumentTranslationFailedReference,
  DocumentTranslationPendingReference,
  DocumentTranslationReference,
} from '@/types/documentTranslation';
import {
  isFailedTranslationReference,
  isPendingTranslationReference,
} from '@/types/documentTranslation';

import { describe, expect, it } from 'vitest';

const JOB_ID = '5b0c1d7e-9a42-4f3b-8c6d-1e2f3a4b5c6d';
const USER_ID = '7c1d2f0a-4b3e-4c8d-9a6f-2e5b8d1c0f37';
/** A fileId as files_search gives it: a drive id and an item id. */
const FILE_ID = `b!${'Kx7Qm2ZpR4tVw8Yb'.repeat(4)}/01${'K7QW3ZPLMNOA4RST'.repeat(2)}`;

const PENDING: DocumentTranslationPendingReference = {
  async: true,
  jobId: JOB_ID,
  originalFilename: 'Framework agreement.pdf',
  originalFileUrl: `/api/document-translation/content/${JOB_ID}?filename=Framework%20agreement.pdf&ext=pdf&original=true`,
  translatedFilename: 'Framework agreement_fr.pdf',
  targetLanguage: 'fr',
  targetLanguageName: 'French',
  fileExtension: 'pdf',
  submittedAt: '2026-12-04T10:15:00.000Z',
};

const FINISHED: DocumentTranslationReference = {
  originalFilename: 'Framework agreement.pdf',
  originalFileUrl: PENDING.originalFileUrl,
  translatedFilename: 'Framework agreement_fr.pdf',
  jobId: JOB_ID,
  blobPath: `${USER_ID}/translations/${JOB_ID}.pdf`,
  expiresAt: '2026-12-11T10:15:00.000Z',
  targetLanguage: 'fr',
  targetLanguageName: 'French',
  fileExtension: 'pdf',
};

const FAILED: DocumentTranslationFailedReference = {
  failed: true,
  jobId: JOB_ID,
  originalFilename: 'Framework agreement.pdf',
  translatedFilename: 'Framework agreement_fr.pdf',
  targetLanguage: 'fr',
  targetLanguageName: 'French',
  fileExtension: 'pdf',
  failureCode: 'job_not_found',
};

function call(
  id: string,
  translation?: ToolCallRecord['document_translation'],
): ToolCallRecord {
  return {
    id,
    name: FILES_TRANSLATE_TOOL,
    server_label: 'Microsoft 365',
    arguments: JSON.stringify({ fileId: FILE_ID, language: 'French' }),
    status: 'completed',
    output: 'Started translating "Framework agreement.pdf" into French',
    error: null,
    ...(translation && { document_translation: translation }),
  };
}

describe('the files_translate name', () => {
  it('is the name the catalog lists the tool under', () => {
    expect(M365_TOOL_SPECS.map((spec) => spec.name)).toContain(
      FILES_TRANSLATE_TOOL,
    );
  });

  it('is recognised only on the Microsoft 365 server', () => {
    expect(isFilesTranslateCall('builtin-m365', 'files_translate')).toBe(true);
    expect(isFilesTranslateCall('builtin-m365', 'files_read')).toBe(false);
    expect(isFilesTranslateCall('builtin-translation', 'files_translate')).toBe(
      false,
    );
    expect(isFilesTranslateCall('srv-sharepoint', 'files_translate')).toBe(
      false,
    );
    expect(isFilesTranslateCall(null, 'files_translate')).toBe(false);
    expect(isFilesTranslateCall('builtin-m365', undefined)).toBe(false);
  });
});

describe('parseFilesTranslateArguments', () => {
  it('reads the display name and the languages, from text or an object', () => {
    const args = {
      fileId: FILE_ID,
      fileName: ' Budget 2027.xlsx ',
      language: 'Spanish',
      source_language: 'fr',
    };
    const expected = {
      filename: 'Budget 2027.xlsx',
      language: 'Spanish',
      sourceLanguage: 'fr',
    };
    expect(parseFilesTranslateArguments(args)).toEqual(expected);
    expect(parseFilesTranslateArguments(JSON.stringify(args))).toEqual(
      expected,
    );
  });

  it('never offers the opaque file id as a name', () => {
    expect(
      parseFilesTranslateArguments({ fileId: FILE_ID, language: 'es' }),
    ).toEqual({ language: 'es' });
  });

  it.each([
    ['text that is not JSON', '{"fileName":'],
    ['an array', '["Budget.xlsx"]'],
    ['nothing', undefined],
    ['a number', 7],
    ['fields of the wrong type', { fileName: 7, language: ['es'] }],
    ['blank fields', { fileName: '  ', language: '' }],
  ])('reads nothing from %s', (_name, args) => {
    expect(parseFilesTranslateArguments(args)).toEqual({});
  });
});

describe('describeStartedTranslation', () => {
  it('says "translated" for a finished file and "started" for a batch job', () => {
    expect(describeStartedTranslation(FINISHED)).toBe(
      'Translated "Framework agreement.pdf" into French',
    );
    expect(describeStartedTranslation(PENDING)).toBe(
      'Started translating "Framework agreement.pdf" into French',
    );
  });
});

describe('telling the three references apart', () => {
  it('names exactly one of pending, failed or finished', () => {
    expect(isPendingTranslationReference(PENDING)).toBe(true);
    expect(isPendingTranslationReference(FINISHED)).toBe(false);
    expect(isPendingTranslationReference(FAILED)).toBe(false);
    expect(isFailedTranslationReference(FAILED)).toBe(true);
    expect(isFailedTranslationReference(PENDING)).toBe(false);
    expect(isFailedTranslationReference(FINISHED)).toBe(false);
  });

  it('lists a failed translation among a reply cards too', () => {
    expect(
      documentTranslationsOf([
        call('a', FAILED),
        call('b'),
        call('c', PENDING),
      ]),
    ).toEqual([FAILED, PENDING]);
  });
});

describe('settleDocumentTranslation', () => {
  const user = { role: 'user', content: 'Translate it' } as ConversationEntry;
  const reply = (calls: ToolCallRecord[]): ConversationEntry =>
    ({
      type: 'assistant_group',
      activeIndex: 0,
      versions: [
        { content: 'Started.', messageType: 'TEXT', toolCalls: calls },
      ],
    }) as never as ConversationEntry;

  it('returns new entries only along the path that changed', () => {
    const untouched = reply([call('other')]);
    const messages = [user, untouched, reply([call('job', PENDING)])];

    const next = settleDocumentTranslation(messages, JOB_ID, FINISHED);

    expect(next).not.toBe(messages);
    expect(next[0]).toBe(user);
    expect(next[1]).toBe(untouched);
    expect(next[2]).toEqual(reply([call('job', FINISHED)]));
    // The input is not mutated.
    expect(messages[2]).toEqual(reply([call('job', PENDING)]));
  });

  it('returns the same array when the job has no pending record', () => {
    const settled = [user, reply([call('job', FINISHED)])];
    expect(settleDocumentTranslation(settled, JOB_ID, FAILED)).toBe(settled);

    const none = [user, reply([call('plain')]), { ...user }];
    expect(settleDocumentTranslation(none, JOB_ID, FINISHED)).toBe(none);
    expect(settleDocumentTranslation([], JOB_ID, FINISHED)).toEqual([]);
  });
});
