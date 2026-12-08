import { Session } from 'next-auth';
import { NextRequest, NextResponse } from 'next/server';

import { DeckFormatError } from '@/lib/services/documentTranslation/deck/deckText';
import {
  DOCUMENT_TRANSLATION_ERROR_CODES,
  DocumentTranslationError,
  DocumentTranslationErrorCode,
  isDocumentTranslationError,
} from '@/lib/services/documentTranslation/documentTranslationError';
import {
  StartDocumentTranslationInput,
  TRANSLATION_JOBS_LIMIT_KEY,
  isPendingDocumentTranslation,
  startDocumentTranslation,
} from '@/lib/services/documentTranslation/startDocumentTranslation';
import { RenderBusyError } from '@/lib/services/documents/render/renderQueue';

import {
  DocumentTranslationPendingReference,
  DocumentTranslationReference,
  MAX_DOCUMENT_SIZE,
  MAX_GLOSSARY_SIZE,
  TRANSLATION_EXPIRY_DAYS,
  TRANSLATION_PAGES_LIMIT_KEY,
  TRANSLATION_STAGING_CONTAINER,
} from '@/types/documentTranslation';

import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Starting a document translation as a service: what the translate route
 * and a chat tool both call. Storage, the Translator, the limit guard and
 * deck preparation are played; everything the service decides is real.
 */

const mockGuardLimit = vi.hoisted(() => vi.fn());
const mockCountPdfPages = vi.hoisted(() => vi.fn());
const mockTranslateDocument = vi.hoisted(() => vi.fn());
const mockSubmitBatch = vi.hoisted(() => vi.fn());
const mockPrepareDeck = vi.hoisted(() => vi.fn());
/** Every upload: [container, path, content, options]. */
const mockUpload = vi.hoisted(() => vi.fn());
/** Every SAS link signed: [container, path, hours, permissions]. */
const mockSas = vi.hoisted(() => vi.fn());

vi.mock('@/config/environment', () => ({ env: {} }));
vi.mock('@/lib/utils/app/env', () => ({
  getEnvVariable: ({ name }: { name: string }) =>
    name === 'AZURE_BLOB_STORAGE_STAGING_NAME'
      ? 'staging-account'
      : 'user-container',
}));
vi.mock('@/lib/services/limits/routeGuard', () => ({
  guardLimit: mockGuardLimit,
}));
vi.mock('@/lib/utils/server/file/fileHandling', () => ({
  countPdfPages: mockCountPdfPages,
}));
vi.mock(
  '@/lib/services/documentTranslation/documentTranslationService',
  () => ({
    DocumentTranslationService: class {
      translateDocument = mockTranslateDocument;
      submitBatchTranslation = mockSubmitBatch;
    },
  }),
);
vi.mock(
  '@/lib/services/documentTranslation/deck/deckJob',
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    prepareDeck: mockPrepareDeck,
  }),
);
vi.mock('@/lib/utils/server/blob/blob', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  AzureBlobStorage: class {
    constructor(
      _account: string,
      private container: string,
    ) {}
    upload = (path: string, content: unknown, options: unknown) =>
      mockUpload(this.container, path, content, options);
    generateContainerScopedSasUrl = async (
      path: string,
      hours: number,
      permissions: string,
    ) => {
      mockSas(this.container, path, hours, permissions);
      return `https://staging.example.org/${this.container}/${path}?sp=${permissions}`;
    };
  },
}));

const USER_CONTAINER = 'user-container';
const USER_ID = '7c1d2f0a-4b3e-4c8d-9a6f-2e5b8d1c0f37';
const SESSION = {
  user: { id: USER_ID, displayName: 'Test Person' },
  expires: '2099-01-01T00:00:00.000Z',
} as unknown as Session;

/** Graph ids are long and opaque; these have a real one's shape. */
const M365_SOURCE = {
  driveId: `b!${'Qm9ndXNEcml2ZUlk'.repeat(4)}`,
  parentItemId: `01${'ABCDEFGHJKLMNPQRSTUVWXYZ234567'.repeat(5)}`,
};

const JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PDF_PAGES = 37;
const DECK_SLIDES = 12;

const jobsRollback = vi.fn(async () => undefined);
const pagesRollback = vi.fn(async () => undefined);

/** A 403 as the limit guard builds it. */
const quotaResponse = () =>
  NextResponse.json(
    {
      error: 'You have reached the daily limit for this feature.',
      code: 'RATE_LIMIT_QUOTA_EXCEEDED',
    },
    { status: 403 },
  );

/** An input with a small document of the given name. */
function inputFor(
  filename: string,
  extra: Partial<StartDocumentTranslationInput> = {},
): StartDocumentTranslationInput {
  return {
    session: SESSION,
    document: { data: Buffer.from(`content of ${filename}`), filename },
    targetLanguage: 'fr',
    ...extra,
  };
}

/** Runs the service and returns the typed error it must throw. */
async function failureOf(
  input: StartDocumentTranslationInput,
): Promise<DocumentTranslationError> {
  try {
    await startDocumentTranslation(input);
  } catch (error) {
    if (isDocumentTranslationError(error)) return error;
    throw error;
  }
  throw new Error('startDocumentTranslation did not fail');
}

/** [limit key, amount] of every charge, in order. */
const charges = () =>
  mockGuardLimit.mock.calls.map(([, key, options]) => [
    key,
    options?.amount ?? 1,
  ]);

/** [container, path] of every upload, in order. */
const uploads = () => mockUpload.mock.calls.map((call) => [call[0], call[1]]);

beforeEach(() => {
  vi.clearAllMocks();
  mockUpload.mockResolvedValue(undefined);
  mockTranslateDocument.mockResolvedValue(Buffer.from('contenu traduit'));
  mockSubmitBatch.mockResolvedValue('operation-81f3');
  mockCountPdfPages.mockResolvedValue(PDF_PAGES);
  mockGuardLimit.mockImplementation(async (_session, key: string) => ({
    allowed: true,
    rollback:
      key === TRANSLATION_PAGES_LIMIT_KEY ? pagesRollback : jobsRollback,
  }));
  mockPrepareDeck.mockImplementation(
    async (upload: Buffer, filename: string) => ({
      base: upload,
      serviceCopy: Buffer.from('plain pptx copy'),
      extension: 'pptm',
      filename,
      slides: DECK_SLIDES,
    }),
  );
});

describe('a request that is refused for what it is', () => {
  const refusals: Array<
    [string, StartDocumentTranslationInput, DocumentTranslationErrorCode]
  > = [
    ['an unsupported format', inputFor('archive.zip'), 'UNSUPPORTED_FORMAT'],
    [
      'a document one byte over the limit',
      inputFor('big.docx', {
        document: {
          data: Buffer.alloc(MAX_DOCUMENT_SIZE + 1),
          filename: 'big.docx',
        },
      }),
      'DOCUMENT_TOO_LARGE',
    ],
    [
      'a glossary that is not a glossary format',
      inputFor('report.docx', {
        glossary: { data: Buffer.from('a,b'), filename: 'terms.xlsx' },
      }),
      'UNSUPPORTED_GLOSSARY_FORMAT',
    ],
    [
      'a glossary one byte over the limit',
      inputFor('report.docx', {
        glossary: {
          data: Buffer.alloc(MAX_GLOSSARY_SIZE + 1),
          filename: 'terms.csv',
        },
      }),
      'GLOSSARY_TOO_LARGE',
    ],
    [
      'a target language the catalog does not have',
      inputFor('report.docx', { targetLanguage: 'xx-klingon' }),
      'INVALID_TARGET_LANGUAGE',
    ],
    [
      'a source language the catalog does not have',
      inputFor('report.docx', { sourceLanguage: 'French' }),
      'INVALID_SOURCE_LANGUAGE',
    ],
  ];

  it.each(refusals)(
    'refuses %s without touching the daily allowance',
    async (_what, input, code) => {
      const error = await failureOf(input);

      expect(error.code).toBe(code);
      expect(error.message.length).toBeGreaterThan(0);
      // The leak this replaces: the job was reserved, then never given back.
      expect(mockGuardLimit).not.toHaveBeenCalled();
      expect(mockTranslateDocument).not.toHaveBeenCalled();
      expect(mockSubmitBatch).not.toHaveBeenCalled();
      expect(mockUpload).not.toHaveBeenCalled();
    },
  );

  it('accepts a document and a glossary exactly at their limits', async () => {
    const started = await startDocumentTranslation(
      inputFor('big.docx', {
        document: {
          data: Buffer.alloc(MAX_DOCUMENT_SIZE),
          filename: 'big.docx',
        },
        glossary: {
          data: Buffer.alloc(MAX_GLOSSARY_SIZE),
          filename: 'terms.TSV',
        },
      }),
    );

    expect(isPendingDocumentTranslation(started)).toBe(false);
    expect(charges()).toEqual([[TRANSLATION_JOBS_LIMIT_KEY, 1]]);
  });

  it('accepts a file with an unusual name by its MIME type', async () => {
    const started = await startDocumentTranslation(
      inputFor('export', {
        document: {
          data: Buffer.from('a,b'),
          filename: 'export',
          mimeType: 'text/csv; charset=utf-8',
        },
      }),
    );
    expect(started.originalFilename).toBe('export');
  });

  it('refuses a session that names no person', async () => {
    const error = await failureOf(
      inputFor('report.docx', {
        session: { expires: SESSION.expires } as Session,
      }),
    );
    expect(error.code).toBe('UNAUTHENTICATED');
    expect(mockGuardLimit).not.toHaveBeenCalled();
  });

  it('names every code it can throw', () => {
    for (const [, , code] of refusals) {
      expect(DOCUMENT_TRANSLATION_ERROR_CODES).toContain(code);
    }
  });
});

describe('the synchronous path', () => {
  it('translates, keeps both files and returns a finished reference', async () => {
    const before = Date.now();
    const started = (await startDocumentTranslation(
      inputFor('Rapport annuel.docx', { sourceLanguage: 'en' }),
    )) as DocumentTranslationReference;

    expect(isPendingDocumentTranslation(started)).toBe(false);
    expect(started.jobId).toMatch(JOB_ID);
    expect(started).toEqual({
      originalFilename: 'Rapport annuel.docx',
      originalFileUrl: `/api/document-translation/content/${started.jobId}?filename=Rapport%20annuel.docx&ext=docx&original=true`,
      translatedFilename: 'Rapport annuel_fr.docx',
      jobId: started.jobId,
      blobPath: `${USER_ID}/translations/${started.jobId}.docx`,
      expiresAt: expect.any(String),
      targetLanguage: 'fr',
      targetLanguageName: 'French',
      fileExtension: 'docx',
    });
    const lifetimeDays =
      (Date.parse(started.expiresAt) - before) / (24 * 60 * 60 * 1000);
    // A clock change (daylight saving) moves a calendar day by an hour.
    expect(Math.abs(lifetimeDays - TRANSLATION_EXPIRY_DAYS)).toBeLessThan(0.1);

    expect(mockTranslateDocument).toHaveBeenCalledWith(
      Buffer.from('content of Rapport annuel.docx'),
      'Rapport annuel.docx',
      { targetLanguage: 'fr', sourceLanguage: 'en' },
      undefined,
      undefined,
    );
    expect(uploads()).toEqual([
      [
        USER_CONTAINER,
        `${USER_ID}/translations/${started.jobId}_original.docx`,
      ],
      [USER_CONTAINER, `${USER_ID}/translations/${started.jobId}.docx`],
    ]);
    expect(mockUpload.mock.calls[1][2]).toEqual(Buffer.from('contenu traduit'));
    expect(mockUpload.mock.calls[1][3]).toEqual({
      blobHTTPHeaders: {
        blobContentType:
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        blobContentDisposition:
          'attachment; filename="Rapport%20annuel_fr.docx"',
      },
    });
    // No batch, no pages: only the job is charged, and it is kept.
    expect(mockSubmitBatch).not.toHaveBeenCalled();
    expect(charges()).toEqual([[TRANSLATION_JOBS_LIMIT_KEY, 1]]);
    expect(jobsRollback).not.toHaveBeenCalled();
  });

  it('passes the glossary, the source folder and a chosen file name through', async () => {
    const glossary = { data: Buffer.from('MSF,MSF'), filename: 'terms.csv' };
    const started = (await startDocumentTranslation(
      inputFor('notes.txt', {
        glossary,
        m365Source: M365_SOURCE,
        customOutputFilename: 'notes en français.txt',
        // An empty source language means: detect it.
        sourceLanguage: '',
      }),
    )) as DocumentTranslationReference;

    expect(mockTranslateDocument).toHaveBeenCalledWith(
      expect.any(Buffer),
      'notes.txt',
      { targetLanguage: 'fr', sourceLanguage: undefined },
      glossary.data,
      'terms.csv',
    );
    expect(started.translatedFilename).toBe('notes en français.txt');
    expect(started.m365Source).toEqual(M365_SOURCE);
  });

  it('gives the job back and says TRANSLATION_FAILED when the translator fails', async () => {
    const cause = new Error('InvalidRequest: the document is corrupt');
    mockTranslateDocument.mockRejectedValue(cause);

    const error = await failureOf(inputFor('report.docx'));

    expect(error.code).toBe('TRANSLATION_FAILED');
    expect(error.cause).toBe(cause);
    // The translator's own words stay in the cause, out of the message.
    expect(error.message).not.toContain('InvalidRequest');
    expect(jobsRollback).toHaveBeenCalledTimes(1);
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('gives the job back when the translation cannot be stored', async () => {
    mockUpload.mockRejectedValue(new Error('storage unreachable'));

    const error = await failureOf(inputFor('report.docx'));

    expect(error.code).toBe('TRANSLATION_FAILED');
    expect(jobsRollback).toHaveBeenCalledTimes(1);
  });

  it.each([
    'AZURE_TRANSLATOR_ENDPOINT or AZURE_AI_FOUNDRY_ENDPOINT must be set',
    'Missing environment variable AZURE_BLOB_STORAGE_STAGING_NAME',
  ])('says SERVICE_NOT_CONFIGURED for "%s"', async (message) => {
    mockTranslateDocument.mockRejectedValue(new Error(message));

    const error = await failureOf(inputFor('report.docx'));

    expect(error.code).toBe('SERVICE_NOT_CONFIGURED');
    expect(error.message).toContain('administrator');
    expect(jobsRollback).toHaveBeenCalledTimes(1);
  });
});

describe('the daily job allowance', () => {
  it('refuses with QUOTA_EXCEEDED and the guard’s own response, starting nothing', async () => {
    const response = quotaResponse();
    mockGuardLimit.mockResolvedValue({ allowed: false, response });

    const error = await failureOf(inputFor('report.docx'));

    expect(error.code).toBe('QUOTA_EXCEEDED');
    expect(error.response).toBe(response);
    expect(error.message).toBe(
      'You have reached the daily limit for this feature.',
    );
    // The response is still readable by the route that returns it.
    expect((await response.json()).code).toBe('RATE_LIMIT_QUOTA_EXCEEDED');
    expect(mockTranslateDocument).not.toHaveBeenCalled();
    expect(jobsRollback).not.toHaveBeenCalled();
  });

  it('has a sentence of its own when the response carries none', async () => {
    mockGuardLimit.mockResolvedValue({
      allowed: false,
      response: new NextResponse('not json', { status: 403 }),
    });

    const error = await failureOf(inputFor('report.docx'));

    expect(error.code).toBe('QUOTA_EXCEEDED');
    expect(error.message).toMatch(/allowance/);
  });

  it('warms group limits with the request when there is one, and works without', async () => {
    const request = new NextRequest('http://localhost:3000/api/chat', {
      method: 'POST',
    });
    await startDocumentTranslation(inputFor('a.txt', { request }));
    await startDocumentTranslation(inputFor('b.txt'));

    expect(mockGuardLimit.mock.calls[0][2]).toEqual({ req: request });
    expect(mockGuardLimit.mock.calls[1][2]).toEqual({ req: undefined });
  });
});

describe('the batch path, for a PDF', () => {
  it('stages the file, submits the batch, records the job and returns a pending reference', async () => {
    const glossary = { data: Buffer.from('a\tb'), filename: 'terms.tsv' };
    const started = (await startDocumentTranslation(
      inputFor('Manuel.pdf', { glossary, m365Source: M365_SOURCE }),
    )) as DocumentTranslationPendingReference;

    expect(isPendingDocumentTranslation(started)).toBe(true);
    expect(started.jobId).toMatch(JOB_ID);
    const base = `${USER_ID}/translations/${started.jobId}`;
    expect(started).toEqual({
      async: true,
      jobId: started.jobId,
      originalFilename: 'Manuel.pdf',
      originalFileUrl: `/api/document-translation/content/${started.jobId}?filename=Manuel.pdf&ext=pdf&original=true`,
      translatedFilename: 'Manuel_fr.pdf',
      targetLanguage: 'fr',
      targetLanguageName: 'French',
      fileExtension: 'pdf',
      submittedAt: expect.any(String),
    });

    expect(mockTranslateDocument).not.toHaveBeenCalled();
    expect(charges()).toEqual([
      [TRANSLATION_JOBS_LIMIT_KEY, 1],
      [TRANSLATION_PAGES_LIMIT_KEY, PDF_PAGES],
    ]);
    // The person's copy, the staged copy, the staged glossary, the record.
    expect(uploads()).toEqual([
      [USER_CONTAINER, `${base}_original.pdf`],
      [TRANSLATION_STAGING_CONTAINER, `${base}_original.pdf`],
      [TRANSLATION_STAGING_CONTAINER, `${base}_glossary.tsv`],
      [USER_CONTAINER, `${USER_ID}/translations/jobs/${started.jobId}.json`],
    ]);
    // Only the staging container is ever signed: source and glossary to
    // read, the target to write, all for the same few hours.
    expect(mockSas.mock.calls).toEqual([
      [TRANSLATION_STAGING_CONTAINER, `${base}_glossary.tsv`, 4, 'rl'],
      [TRANSLATION_STAGING_CONTAINER, `${base}_original.pdf`, 4, 'rl'],
      [TRANSLATION_STAGING_CONTAINER, `${base}.pdf`, 4, 'wl'],
    ]);
    expect(mockSubmitBatch).toHaveBeenCalledWith({
      sourceUrl: expect.stringContaining(`${base}_original.pdf?sp=rl`),
      targetUrl: expect.stringContaining(`${base}.pdf?sp=wl`),
      targetLanguage: 'fr',
      sourceLanguage: undefined,
      glossaryUrl: expect.stringContaining(`${base}_glossary.tsv?sp=rl`),
      glossaryFormat: 'tsv',
      // The submit's own time limit (BATCH_SUBMIT_TIMEOUT_MS).
      signal: expect.any(AbortSignal),
    });
    const record = JSON.parse(mockUpload.mock.calls[3][2] as string);
    expect(record).toEqual({
      jobId: started.jobId,
      userId: USER_ID,
      operationId: 'operation-81f3',
      filename: 'Manuel.pdf',
      translatedFilename: 'Manuel_fr.pdf',
      ext: 'pdf',
      targetLanguage: 'fr',
      createdAt: expect.any(Number),
      m365Source: M365_SOURCE,
    });
    expect(jobsRollback).not.toHaveBeenCalled();
    expect(pagesRollback).not.toHaveBeenCalled();
  });

  it('refuses a PDF over the page allowance, stores nothing and gives the job back', async () => {
    const response = quotaResponse();
    mockGuardLimit.mockImplementation(async (_session, key: string) =>
      key === TRANSLATION_PAGES_LIMIT_KEY
        ? { allowed: false, response }
        : { allowed: true, rollback: jobsRollback },
    );

    const error = await failureOf(inputFor('Manuel.pdf'));

    expect(error.code).toBe('QUOTA_EXCEEDED');
    expect(error.response).toBe(response);
    expect(mockUpload).not.toHaveBeenCalled();
    expect(mockSubmitBatch).not.toHaveBeenCalled();
    expect(jobsRollback).toHaveBeenCalledTimes(1);
    expect(pagesRollback).not.toHaveBeenCalled();
  });

  it('gives back the job and the pages when the batch cannot be submitted', async () => {
    mockSubmitBatch.mockRejectedValue(new Error('translator unavailable'));

    const error = await failureOf(inputFor('Manuel.pdf'));

    expect(error.code).toBe('TRANSLATION_FAILED');
    expect(jobsRollback).toHaveBeenCalledTimes(1);
    expect(pagesRollback).toHaveBeenCalledTimes(1);
    // No record of a job that never started.
    expect(
      uploads().some(([, path]) => (path as string).includes('/jobs/')),
    ).toBe(false);
  });

  it('gives back the job and the pages when the job record cannot be written', async () => {
    mockUpload.mockImplementation(async (_container, path: string) => {
      if (path.includes('/jobs/')) throw new Error('storage unreachable');
    });

    const error = await failureOf(inputFor('Manuel.pdf'));

    expect(error.code).toBe('TRANSLATION_FAILED');
    expect(jobsRollback).toHaveBeenCalledTimes(1);
    expect(pagesRollback).toHaveBeenCalledTimes(1);
  });

  it('does not charge pages when they cannot be counted', async () => {
    mockCountPdfPages.mockRejectedValue(new Error('not a PDF'));
    const signal = new AbortController().signal;

    const started = await startDocumentTranslation(
      inputFor('Manuel.pdf', { signal }),
    );

    expect(isPendingDocumentTranslation(started)).toBe(true);
    expect(mockCountPdfPages).toHaveBeenCalledWith(expect.any(Buffer), {
      signal,
    });
    expect(charges()).toEqual([[TRANSLATION_JOBS_LIMIT_KEY, 1]]);
  });
});

describe('the batch path, for a presentation', () => {
  it('charges its slides, stages the .pptx copy and records how to finish it', async () => {
    const started = (await startDocumentTranslation(
      inputFor('Formation.pptm', { translateNotes: false }),
    )) as DocumentTranslationPendingReference;

    const base = `${USER_ID}/translations/${started.jobId}`;
    expect(started.fileExtension).toBe('pptm');
    expect(charges()).toEqual([
      [TRANSLATION_JOBS_LIMIT_KEY, 1],
      [TRANSLATION_PAGES_LIMIT_KEY, DECK_SLIDES],
    ]);
    expect(mockCountPdfPages).not.toHaveBeenCalled();
    expect(uploads()).toEqual([
      [USER_CONTAINER, `${base}_original.pptm`],
      [TRANSLATION_STAGING_CONTAINER, `${base}_original.pptx`],
      [USER_CONTAINER, `${USER_ID}/translations/jobs/${started.jobId}.json`],
    ]);
    expect(mockUpload.mock.calls[1][2]).toEqual(Buffer.from('plain pptx copy'));
    expect(JSON.parse(mockUpload.mock.calls[2][2] as string)).toMatchObject({
      ext: 'pptm',
      serviceExt: 'pptx',
      translateNotes: false,
    });
  });

  it('translates speaker notes unless told otherwise', async () => {
    await startDocumentTranslation(inputFor('Formation.pptx'));
    expect(JSON.parse(mockUpload.mock.calls[2][2] as string)).toMatchObject({
      translateNotes: true,
    });
  });

  it('refuses an unreadable deck with DECK_REJECTED, charges no pages and gives the job back', async () => {
    const cause = new DeckFormatError('The presentation has no slides.');
    mockPrepareDeck.mockRejectedValue(cause);

    const error = await failureOf(inputFor('Formation.pptx'));

    expect(error.code).toBe('DECK_REJECTED');
    expect(error.cause).toBe(cause);
    expect(error.message).toBe(
      'This presentation cannot be read: The presentation has no slides.',
    );
    expect(error.response?.status).toBe(422);
    expect(await error.response?.json()).toMatchObject({
      code: 'DECK_UNREADABLE',
    });
    expect(charges()).toEqual([[TRANSLATION_JOBS_LIMIT_KEY, 1]]);
    expect(jobsRollback).toHaveBeenCalledTimes(1);
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('keeps the converter’s "busy, retry" answer on the error', async () => {
    mockPrepareDeck.mockRejectedValue(new RenderBusyError(3));

    const error = await failureOf(inputFor('Ancien.ppt'));

    expect(error.code).toBe('DECK_REJECTED');
    expect(error.response?.status).toBe(503);
    expect(error.response?.headers.get('Retry-After')).toBeTruthy();
    expect(error.message).toContain('busy');
    expect(jobsRollback).toHaveBeenCalledTimes(1);
  });

  it('treats any other preparation fault as a failed translation', async () => {
    mockPrepareDeck.mockRejectedValue(new Error('ENOSPC: no space left'));

    const error = await failureOf(inputFor('Formation.pptx'));

    expect(error.code).toBe('TRANSLATION_FAILED');
    expect(error.response).toBeUndefined();
    expect(jobsRollback).toHaveBeenCalledTimes(1);
  });
});

/**
 * A caller's stop signal (a chat tool's deadline, an abandoned request).
 * Stopping must end in a refund: before this, the service carried on, kept
 * the job charged and stored a file nobody was shown.
 */
describe('a request that is stopped', () => {
  /** A service call that never answers and ignores its signal. */
  const never = () => new Promise<never>(() => undefined);

  it('rejects at once, gives the job back and stores nothing, even when the Translator never answers', async () => {
    const stop = new AbortController();
    mockTranslateDocument.mockImplementation(never);
    const failure = failureOf(inputFor('report.docx', { signal: stop.signal }));
    await vi.waitFor(() => expect(mockTranslateDocument).toHaveBeenCalled());
    expect(jobsRollback).not.toHaveBeenCalled();

    const reason = new Error('deadline passed');
    stop.abort(reason);
    const error = await failure;

    expect(error.code).toBe('TRANSLATION_FAILED');
    expect(error.cause).toBe(reason);
    expect(jobsRollback).toHaveBeenCalledTimes(1);
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('hands the signal to the Translator request', async () => {
    const stop = new AbortController();
    await startDocumentTranslation(
      inputFor('report.docx', { signal: stop.signal }),
    );
    expect(mockTranslateDocument.mock.calls[0][2]).toMatchObject({
      signal: stop.signal,
    });
  });

  it('bounds the batch submit with its own time limit, not the stop signal', async () => {
    const stop = new AbortController();
    await startDocumentTranslation(
      inputFor('Contrat.pdf', { signal: stop.signal }),
    );
    const submitSignal = mockSubmitBatch.mock.calls[0][0].signal;
    expect(submitSignal).toBeInstanceOf(AbortSignal);
    expect(submitSignal).not.toBe(stop.signal);
    // The caller's stop does not reach a request that may already have
    // been accepted.
    stop.abort(new Error('client went away'));
    expect(submitSignal.aborted).toBe(false);
  });

  it('keeps a batch that was stopped while it was being submitted: the job runs, so it is charged and returned', async () => {
    const stop = new AbortController();
    let accept!: (operationId: string) => void;
    mockSubmitBatch.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          accept = resolve;
        }),
    );
    const starting = startDocumentTranslation(
      inputFor('Contrat.pdf', { signal: stop.signal }),
    );
    await vi.waitFor(() => expect(mockSubmitBatch).toHaveBeenCalled());

    stop.abort(new Error('deadline passed'));
    accept('operation-after-stop');
    const started = await starting;

    expect(isPendingDocumentTranslation(started)).toBe(true);
    expect(jobsRollback).not.toHaveBeenCalled();
    expect(pagesRollback).not.toHaveBeenCalled();
  });

  it('gives everything back when the submit itself fails after a stop', async () => {
    const stop = new AbortController();
    let refuse!: (error: Error) => void;
    mockSubmitBatch.mockImplementation(
      () =>
        new Promise<string>((_, reject) => {
          refuse = reject;
        }),
    );
    const failure = failureOf(inputFor('Contrat.pdf', { signal: stop.signal }));
    await vi.waitFor(() => expect(mockSubmitBatch).toHaveBeenCalled());

    stop.abort(new Error('deadline passed'));
    refuse(new Error('Batch translation submit failed: HTTP 503'));
    const error = await failure;

    expect(error.code).toBe('TRANSLATION_FAILED');
    expect(jobsRollback).toHaveBeenCalledTimes(1);
    expect(pagesRollback).toHaveBeenCalledTimes(1);
  });

  it('stores nothing when the Translator answers after the stop', async () => {
    const stop = new AbortController();
    let answer!: (translated: Buffer) => void;
    mockTranslateDocument.mockImplementation(
      () =>
        new Promise<Buffer>((resolve) => {
          answer = resolve;
        }),
    );
    const failure = failureOf(inputFor('report.docx', { signal: stop.signal }));
    await vi.waitFor(() => expect(mockTranslateDocument).toHaveBeenCalled());
    stop.abort(new Error('client went away'));
    await failure;

    answer(Buffer.from('contenu traduit'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mockUpload).not.toHaveBeenCalled();
    expect(jobsRollback).toHaveBeenCalledTimes(1);
  });

  it('charges nothing when it was stopped before it began', async () => {
    const stop = new AbortController();
    stop.abort(new Error('client went away'));
    const error = await failureOf(
      inputFor('report.docx', { signal: stop.signal }),
    );
    expect(error.code).toBe('TRANSLATION_FAILED');
    expect(mockGuardLimit).not.toHaveBeenCalled();
    expect(mockTranslateDocument).not.toHaveBeenCalled();
  });

  it('does not submit a batch that was stopped while its pages were counted, and gives the job back', async () => {
    const stop = new AbortController();
    let counted!: (pages: number) => void;
    mockCountPdfPages.mockImplementation(
      () =>
        new Promise<number>((resolve) => {
          counted = resolve;
        }),
    );
    const failure = failureOf(inputFor('Contrat.pdf', { signal: stop.signal }));
    await vi.waitFor(() => expect(mockCountPdfPages).toHaveBeenCalled());
    stop.abort(new Error('deadline passed'));
    await failure;
    expect(jobsRollback).toHaveBeenCalledTimes(1);

    // The count comes back late: the pages it then reserves are returned
    // at once, and the batch is never submitted.
    counted(PDF_PAGES);
    await vi.waitFor(() => expect(pagesRollback).toHaveBeenCalledTimes(1));
    expect(mockSubmitBatch).not.toHaveBeenCalled();
    expect(mockUpload).not.toHaveBeenCalled();
  });

  it('finishes normally when the signal never fires', async () => {
    const stop = new AbortController();
    const started = await startDocumentTranslation(
      inputFor('report.docx', { signal: stop.signal }),
    );
    expect(isPendingDocumentTranslation(started)).toBe(false);
    expect(jobsRollback).not.toHaveBeenCalled();
  });
});
