import { NextRequest } from 'next/server';

import {
  MAX_DOCUMENT_SIZE,
  MAX_GLOSSARY_SIZE,
} from '@/types/documentTranslation';

import { createMockSession, parseJsonResponse } from './helpers';

import { POST } from '@/app/api/document-translation/translate/route';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * What the translate route answers when it refuses a request, and that a
 * refusal for what the request is never touches the daily allowance. The
 * route used to reserve a job first and return without giving it back.
 */

const mockAuth = vi.hoisted(() => vi.fn());
const mockGuardLimit = vi.hoisted(() => vi.fn());
const mockTranslateDocument = vi.hoisted(() => vi.fn());
const mockUpload = vi.hoisted(() => vi.fn());
const mockLogSuccess = vi.hoisted(() => vi.fn());
const mockLogError = vi.hoisted(() => vi.fn());

vi.mock('@/auth', () => ({ auth: mockAuth }));
vi.mock('@/config/environment', () => ({ env: {} }));
vi.mock('@/lib/utils/app/env', () => ({
  getEnvVariable: () => 'test-storage',
}));
vi.mock('@/lib/utils/server/observability', () => ({
  createApiLoggingContext: () => ({
    logger: {
      logTranslationSuccess: mockLogSuccess,
      logTranslationError: mockLogError,
    },
    timer: { elapsed: () => 1 },
    getErrorMessage: (e: unknown) => (e instanceof Error ? e.message : `${e}`),
  }),
}));
vi.mock('@/lib/services/limits/routeGuard', () => ({
  guardLimit: mockGuardLimit,
}));
vi.mock(
  '@/lib/services/documentTranslation/documentTranslationService',
  () => ({
    DocumentTranslationService: class {
      translateDocument = mockTranslateDocument;
      submitBatchTranslation = vi.fn();
    },
  }),
);
vi.mock('@/lib/utils/server/blob/blob', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  AzureBlobStorage: class {
    upload = mockUpload;
  },
}));

const jobsRollback = vi.fn(async () => undefined);

interface Upload {
  name: string;
  bytes?: number;
  type?: string;
}

function translateRequest(
  document: Upload | null,
  fields: Record<string, string> = { targetLanguage: 'fr' },
  glossary?: Upload,
): NextRequest {
  const form = new FormData();
  const file = (upload: Upload) =>
    new File([new Uint8Array(upload.bytes ?? 3)], upload.name, {
      type: upload.type ?? '',
    });
  if (document) form.append('document', file(document));
  if (glossary) form.append('glossary', file(glossary));
  for (const [key, value] of Object.entries(fields)) form.append(key, value);
  return new NextRequest(
    'http://localhost:3000/api/document-translation/translate',
    { method: 'POST', body: form },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockAuth.mockResolvedValue(createMockSession());
  mockUpload.mockResolvedValue(undefined);
  mockTranslateDocument.mockResolvedValue(Buffer.from('traduit'));
  mockGuardLimit.mockResolvedValue({ allowed: true, rollback: jobsRollback });
});

describe('POST /api/document-translation/translate refusals', () => {
  it.each([
    [
      'a document over the size limit',
      translateRequest({ name: 'big.docx', bytes: MAX_DOCUMENT_SIZE + 1 }),
      413,
      {
        error: 'Payload exceeds maximum size of 40MB',
        details: 'Document size exceeds maximum allowed size.',
        code: 'PAYLOAD_TOO_LARGE',
      },
    ],
    [
      'a glossary in an unsupported format',
      translateRequest({ name: 'report.docx' }, undefined, {
        name: 'terms.xlsx',
      }),
      400,
      {
        error:
          'Unsupported glossary format. Supported formats: .csv, .tsv, .xlf, .xliff',
        details: 'UNSUPPORTED_GLOSSARY_FORMAT',
        code: 'BAD_REQUEST',
      },
    ],
    [
      'a glossary over the size limit',
      translateRequest({ name: 'report.docx' }, undefined, {
        name: 'terms.csv',
        bytes: MAX_GLOSSARY_SIZE + 1,
      }),
      413,
      {
        error: 'Payload exceeds maximum size of 1MB',
        details: 'Glossary file size exceeds maximum allowed size.',
        code: 'PAYLOAD_TOO_LARGE',
      },
    ],
    [
      'an unknown target language',
      translateRequest({ name: 'report.docx' }, { targetLanguage: 'French' }),
      400,
      {
        error: 'Invalid target language code: French',
        details: 'INVALID_TARGET_LANGUAGE',
        code: 'BAD_REQUEST',
      },
    ],
    [
      'an unknown source language',
      translateRequest(
        { name: 'report.docx' },
        { targetLanguage: 'fr', sourceLanguage: 'zz' },
      ),
      400,
      {
        error: 'Invalid source language code: zz',
        details: 'INVALID_SOURCE_LANGUAGE',
        code: 'BAD_REQUEST',
      },
    ],
    [
      'an unsupported document format',
      translateRequest({ name: 'archive.zip' }),
      400,
      {
        error:
          'Unsupported document format. Supported formats: .txt, .html, .docx, .xlsx, .pptx, .pdf, .msg, .xliff, .csv, .tsv, .mhtml',
        details: 'UNSUPPORTED_FORMAT',
        code: 'BAD_REQUEST',
      },
    ],
  ])(
    'refuses %s with the same response as before, and reserves nothing',
    async (_what, request, status, body) => {
      const response = await POST(request);

      expect(response.status).toBe(status);
      expect(await parseJsonResponse(response)).toEqual(body);
      // Nothing reserved means nothing to leak.
      expect(mockGuardLimit).not.toHaveBeenCalled();
      expect(mockTranslateDocument).not.toHaveBeenCalled();
      expect(mockUpload).not.toHaveBeenCalled();
    },
  );

  it('accepts a document exactly at the size limit and charges one job', async () => {
    const response = await POST(
      translateRequest({ name: 'big.docx', bytes: MAX_DOCUMENT_SIZE }),
    );

    expect(response.status).toBe(200);
    expect(mockGuardLimit).toHaveBeenCalledTimes(1);
    expect(jobsRollback).not.toHaveBeenCalled();
    expect(mockLogSuccess).toHaveBeenCalledWith(
      expect.objectContaining({
        targetLanguage: 'fr',
        contentLength: MAX_DOCUMENT_SIZE,
        isDocumentTranslation: true,
      }),
    );
  });

  it('answers the missing fields before anything else', async () => {
    const noDocument = await POST(translateRequest(null));
    expect(noDocument.status).toBe(400);
    expect((await parseJsonResponse(noDocument)).details).toBe(
      'MISSING_DOCUMENT',
    );

    const noLanguage = await POST(translateRequest({ name: 'a.docx' }, {}));
    expect(noLanguage.status).toBe(400);
    expect((await parseJsonResponse(noLanguage)).details).toBe(
      'MISSING_TARGET_LANGUAGE',
    );
    expect(mockGuardLimit).not.toHaveBeenCalled();
  });

  it('refuses a text field sent where the document belongs', async () => {
    const form = new FormData();
    form.append('document', 'not a file');
    form.append('targetLanguage', 'fr');
    const response = await POST(
      new NextRequest(
        'http://localhost:3000/api/document-translation/translate',
        { method: 'POST', body: form },
      ),
    );

    expect(response.status).toBe(400);
    expect((await parseJsonResponse(response)).details).toBe(
      'UNSUPPORTED_FORMAT',
    );
  });

  it('gives the job back, logs and answers TRANSLATION_FAILED with the cause', async () => {
    mockTranslateDocument.mockRejectedValue(new Error('translator timed out'));

    const response = await POST(translateRequest({ name: 'report.docx' }));

    expect(response.status).toBe(500);
    expect(await parseJsonResponse(response)).toEqual({
      error: 'Document translation failed: translator timed out',
      code: 'TRANSLATION_FAILED',
    });
    expect(jobsRollback).toHaveBeenCalledTimes(1);
    expect(mockLogError).toHaveBeenCalledWith(
      expect.objectContaining({
        errorCode: 'TRANSLATION_FAILED',
        errorMessage: 'translator timed out',
      }),
    );
  });

  it('answers SERVICE_NOT_CONFIGURED when the translator is not set up', async () => {
    mockTranslateDocument.mockRejectedValue(
      new Error('AZURE_TRANSLATOR_ENDPOINT is not set'),
    );

    const response = await POST(translateRequest({ name: 'report.docx' }));

    expect(response.status).toBe(500);
    expect(await parseJsonResponse(response)).toEqual({
      error:
        'Document translation service is not configured. Please contact your administrator.',
      code: 'SERVICE_NOT_CONFIGURED',
    });
    expect(mockLogError).toHaveBeenCalledWith(
      expect.objectContaining({ errorCode: 'SERVICE_NOT_CONFIGURED' }),
    );
    expect(jobsRollback).toHaveBeenCalledTimes(1);
  });
});
