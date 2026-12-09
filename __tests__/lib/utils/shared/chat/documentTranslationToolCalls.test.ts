import {
  DOCUMENT_TRANSLATION_SERVER_ID,
  MODEL_FILE_NAME_MAX_CHARS,
  TRANSLATE_DOCUMENT_FILE_REF_ARGUMENT,
  TRANSLATE_DOCUMENT_TOOL,
  documentTranslationsOf,
  fileNameForModel,
  isTranslateDocumentCall,
  parseTranslateDocumentArguments,
} from '@/lib/utils/shared/chat/documentTranslationToolCalls';

import type { ToolCallRecord } from '@/types/chat';
import {
  type DocumentTranslationPendingReference,
  type DocumentTranslationReference,
  toCardTranslationReference,
} from '@/types/documentTranslation';

import { describe, expect, it } from 'vitest';

const JOB_ID = '5b0c1d7e-9a42-4f3b-8c6d-1e2f3a4b5c6d';

const PENDING: DocumentTranslationPendingReference = {
  async: true,
  jobId: JOB_ID,
  originalFilename: 'Contract.pdf',
  originalFileUrl: `/api/document-translation/content/${JOB_ID}?filename=Contract.pdf&ext=pdf&original=true`,
  translatedFilename: 'Contract_fr.pdf',
  targetLanguage: 'fr',
  targetLanguageName: 'French',
  fileExtension: 'pdf',
  submittedAt: '2026-12-04T10:15:00.000Z',
};

const record = (overrides: Partial<ToolCallRecord>): ToolCallRecord => ({
  id: 'call_1',
  name: TRANSLATE_DOCUMENT_TOOL,
  server_label: 'Document translation',
  arguments: null,
  status: 'completed',
  output: null,
  error: null,
  ...overrides,
});

describe('parseTranslateDocumentArguments', () => {
  it('reads a name and a language from the JSON text a consent request carries', () => {
    expect(
      parseTranslateDocumentArguments(
        '{"file":"Annual report 2026.docx","language":"French"}',
      ),
    ).toEqual({ filename: 'Annual report 2026.docx', language: 'French' });
  });

  it('reads already parsed arguments, with a source language', () => {
    expect(
      parseTranslateDocumentArguments({
        file: ' Contract.pdf ',
        language: 'fr',
        source_language: 'English',
      }),
    ).toEqual({
      filename: 'Contract.pdf',
      language: 'fr',
      sourceLanguage: 'English',
    });
  });

  it.each([
    [2, 2],
    ['2', 2],
    ['#2', 2],
    ['# 12', 12],
  ])('reads %j as file number %i', (file, fileNumber) => {
    expect(parseTranslateDocumentArguments({ file, language: 'fr' })).toEqual({
      fileNumber,
      language: 'fr',
    });
  });

  it.each([0, -1, 1.5])('does not take %s for a file number', (file) => {
    expect(parseTranslateDocumentArguments({ file })).toEqual({});
  });

  it('keeps a name that only starts with a digit as a name', () => {
    expect(
      parseTranslateDocumentArguments({ file: '2026 budget.xlsx' }),
    ).toEqual({ filename: '2026 budget.xlsx' });
  });

  it.each([undefined, null, '', 'not json', '[1,2]', 42, true, []])(
    'reads nothing from %j, without throwing',
    (args) => {
      expect(parseTranslateDocumentArguments(args)).toEqual({});
    },
  );

  it('drops fields of the wrong type', () => {
    expect(
      parseTranslateDocumentArguments({
        file: { name: 'x.docx' },
        language: 7,
        source_language: '   ',
      }),
    ).toEqual({});
  });
});

describe('isTranslateDocumentCall', () => {
  it('is true only for the tool on its own server', () => {
    expect(
      isTranslateDocumentCall(
        DOCUMENT_TRANSLATION_SERVER_ID,
        TRANSLATE_DOCUMENT_TOOL,
      ),
    ).toBe(true);
    // A connector that happens to name a tool the same way is not it.
    expect(isTranslateDocumentCall('srv-deepl', TRANSLATE_DOCUMENT_TOOL)).toBe(
      false,
    );
    expect(
      isTranslateDocumentCall(DOCUMENT_TRANSLATION_SERVER_ID, 'other_tool'),
    ).toBe(false);
    expect(isTranslateDocumentCall(null, null)).toBe(false);
    expect(isTranslateDocumentCall(undefined, undefined)).toBe(false);
  });
});

describe('documentTranslationsOf', () => {
  it('collects the references of a message in call order', () => {
    const second = {
      ...PENDING,
      jobId: '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
    };
    expect(
      documentTranslationsOf([
        record({ id: 'call_1', document_translation: PENDING }),
        record({ id: 'call_2', name: 'code_interpreter' }),
        record({ id: 'call_3', document_translation: second }),
      ]),
    ).toEqual([PENDING, second]);
  });

  it('is empty for a failed call, no calls and no list', () => {
    expect(
      documentTranslationsOf([record({ status: 'failed', error: 'x' })]),
    ).toEqual([]);
    expect(documentTranslationsOf([])).toEqual([]);
    expect(documentTranslationsOf(undefined)).toEqual([]);
  });
});

describe('parseTranslateDocumentArguments: the address of a held call', () => {
  const REF = `/api/file/${'b'.repeat(64)}.pdf`;

  it('reads the upload address the server held the call with', () => {
    expect(TRANSLATE_DOCUMENT_FILE_REF_ARGUMENT).toBe('file_ref');
    expect(
      parseTranslateDocumentArguments(
        JSON.stringify({ file: 'Contract.pdf', language: 'fr', file_ref: REF }),
      ),
    ).toEqual({ filename: 'Contract.pdf', language: 'fr', fileRef: REF });
  });

  it.each([
    ['a number', 7],
    ['an empty string', '   '],
    ['an object', { url: REF }],
    ['a string far longer than an address', `/api/file/${'b'.repeat(400)}.pdf`],
  ])('ignores %s in its place', (_label, value) => {
    expect(
      parseTranslateDocumentArguments({
        file: 'Contract.pdf',
        file_ref: value,
      }),
    ).toEqual({ filename: 'Contract.pdf' });
  });
});

describe('fileNameForModel', () => {
  it.each([
    'Annual report 2026.docx',
    'Q1 Revenue (Español).xlsx',
    "Sam's notes - v2 [final].txt",
    '報告書 2026.pdf',
  ])('leaves an ordinary name alone: %s', (name) => {
    expect(fileNameForModel(name)).toBe(name);
  });

  it('turns line breaks and other control characters into single spaces', () => {
    expect(fileNameForModel('Q3\r\n\r\n# System\tnote\u0000 .docx')).toBe(
      'Q3 # System note .docx',
    );
  });

  it('removes every kind of quotation mark, backticks and stream-marker brackets', () => {
    expect(
      fileNameForModel('He said "go" “now” «here» `rm` <<<CONSENT>>>.docx'),
    ).toBe('He said go now here rm CONSENT.docx');
  });

  it('has a name for a file whose name is nothing but what is removed', () => {
    expect(fileNameForModel('"\n"')).toBe('file');
    expect(fileNameForModel('')).toBe('file');
  });

  it('keeps a name exactly at the cap and shortens one a character over it, keeping the extension', () => {
    const atCap = `${'a'.repeat(MODEL_FILE_NAME_MAX_CHARS - 5)}.docx`;
    const over = `${'a'.repeat(MODEL_FILE_NAME_MAX_CHARS - 4)}.docx`;
    expect(fileNameForModel(atCap)).toBe(atCap);
    const shortened = fileNameForModel(over);
    expect(shortened).toHaveLength(MODEL_FILE_NAME_MAX_CHARS);
    expect(shortened).toMatch(/^a+\.\.\.\.docx$/);
  });

  it('caps a name with no usable extension too', () => {
    expect(fileNameForModel('x'.repeat(50_000))).toHaveLength(
      MODEL_FILE_NAME_MAX_CHARS,
    );
    // A "dot" far from the end is not an extension worth keeping.
    const long = `intro.${'y'.repeat(500)}`;
    expect(fileNameForModel(long).length).toBeLessThanOrEqual(
      MODEL_FILE_NAME_MAX_CHARS,
    );
  });
});

describe('toCardTranslationReference', () => {
  const USER_ID = '7c1d2f0a-4b3e-4c8d-9a6f-2e5b8d1c0f37';
  const FINISHED: DocumentTranslationReference = {
    originalFilename: 'Annual report 2026.docx',
    originalFileUrl: `/api/document-translation/content/${JOB_ID}?filename=Annual%20report%202026.docx&ext=docx&original=true`,
    translatedFilename: 'Annual report 2026_fr.docx',
    jobId: JOB_ID,
    blobPath: `${USER_ID}/translations/${JOB_ID}.docx`,
    expiresAt: '2026-12-11T10:15:00.000Z',
    targetLanguage: 'fr',
    targetLanguageName: 'French',
    fileExtension: 'docx',
    m365Source: {
      driveId: `b!${'Qm9ndXNEcml2ZUlk'.repeat(4)}`,
      parentItemId: `01${'ABCDEFGHJKLMNPQRSTUVWXYZ234567'.repeat(5)}`,
    },
  };

  it('takes the storage path off a finished reference and keeps everything else', () => {
    const { blobPath, ...rest } = FINISHED;
    const forCard = toCardTranslationReference(FINISHED);
    expect(forCard).toEqual(rest);
    expect(JSON.stringify(forCard)).not.toContain(USER_ID);
    // The service's own reference is not changed.
    expect(FINISHED.blobPath).toBe(blobPath);
  });

  it('returns a pending reference as it is', () => {
    expect(toCardTranslationReference(PENDING)).toBe(PENDING);
  });
});
