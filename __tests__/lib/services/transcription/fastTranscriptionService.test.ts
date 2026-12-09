/**
 * Tests for the Azure AI Speech fast transcription service: locale mapping,
 * request shape (raw speech, no profanity masking), and error classification
 * consistent with the Whisper service's retry semantics.
 */
import {
  DIARIZATION_MAX_SPEAKERS,
  DIARIZATION_MAX_SPEAKERS_LIMIT,
  FAST_TRANSCRIPTION_MAX_SIZE,
  FastTranscriptionService,
  buildFastTranscriptText,
  buildFastTranscriptionDefinition,
} from '@/lib/services/transcription/fastTranscriptionService';

import { resetCognitiveServicesAuthForTests } from '@/lib/utils/server/azure/cognitiveServicesAuth';

import { TranscriptionError } from '@/types/transcription';

import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';

const SPEECH_ENDPOINT = 'https://test-account.cognitiveservices.azure.com';

/** Mutable so a test can point the service at another endpoint. */
const mockEnv = vi.hoisted(
  () =>
    ({}) as { AZURE_SPEECH_ENDPOINT?: string; AZURE_OPENAI_ENDPOINT?: string },
);
vi.mock('@/config/environment', () => ({ env: mockEnv }));

/** The application identity: issues a fixed token unless a test makes it fail. */
const tokenProvider = vi.hoisted(() => vi.fn());
vi.mock('@azure/identity', () => ({
  DefaultAzureCredential: class {},
  getBearerTokenProvider: () => tokenProvider,
}));

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);

function jsonResponse(
  status: number,
  body: unknown,
  headers?: Record<string, string>,
) {
  return new Response(JSON.stringify(body), { status, headers });
}

describe('FastTranscriptionService', () => {
  let workDir: string;
  let smallPath: string;

  beforeAll(async () => {
    workDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'fast-transcription-test-'),
    );
    smallPath = path.join(workDir, 'small.wav');
    await fs.promises.writeFile(smallPath, 'synthetic test fixture');
  });

  beforeEach(() => {
    resetCognitiveServicesAuthForTests();
    delete mockEnv.AZURE_SPEECH_ENDPOINT;
    mockEnv.AZURE_OPENAI_ENDPOINT = `${SPEECH_ENDPOINT}/`;
    tokenProvider.mockReset();
    tokenProvider.mockResolvedValue('test-entra-token');
  });

  afterEach(() => {
    fetchMock.mockReset();
  });

  afterAll(() => {
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it('sends the mapped locale with profanity filtering off and joins phrases', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, {
        combinedPhrases: [{ text: 'Waa maxay' }, { text: 'warkii maanta?' }],
      }),
    );
    const service = new FastTranscriptionService();
    const transcript = await service.transcribe(smallPath, { language: 'so' });
    expect(transcript).toBe('Waa maxay\nwarkii maanta?');

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(
      `${SPEECH_ENDPOINT}/speechtotext/transcriptions:transcribe?api-version=2025-10-15`,
    );
    expect(init.headers).toEqual({
      Authorization: 'Bearer test-entra-token',
    });
    const definition = JSON.parse(init.body.get('definition'));
    expect(definition).toEqual({
      locales: ['so-SO'],
      profanityFilterMode: 'None',
    });
  });

  it('rejects unmapped languages without calling the API', async () => {
    const service = new FastTranscriptionService();
    await expect(
      service.transcribe(smallPath, { language: 'ht' }),
    ).rejects.toMatchObject({ errorClass: 'permanent' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('classifies HTTP failures like the Whisper service', async () => {
    const service = new FastTranscriptionService();
    const cases: Array<[number, TranscriptionError['errorClass']]> = [
      [400, 'permanent'],
      [401, 'auth'],
      [403, 'auth'],
      [503, 'transient'],
    ];
    for (const [status, errorClass] of cases) {
      fetchMock.mockResolvedValueOnce(
        jsonResponse(status, { error: { message: 'nope' } }),
      );
      await expect(
        service.transcribe(smallPath, { language: 'so' }),
      ).rejects.toMatchObject({ errorClass });
    }
  });

  it('extracts Retry-After from rate-limit responses', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(429, {}, { 'retry-after': '17' }),
    );
    const service = new FastTranscriptionService();
    await expect(
      service.transcribe(smallPath, { language: 'so' }),
    ).rejects.toMatchObject({
      errorClass: 'rate_limit',
      retryAfterSeconds: 17,
    });
  });

  it('tags network failures as transient', async () => {
    fetchMock.mockRejectedValueOnce(new Error('socket hang up'));
    const service = new FastTranscriptionService();
    await expect(
      service.transcribe(smallPath, { language: 'so' }),
    ).rejects.toMatchObject({ errorClass: 'transient' });
  });

  it("hands the caller's signal to the request so a timeout cancels it", async () => {
    const stageAbort = new AbortController();
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { combinedPhrases: [{ text: 'Good afternoon.' }] }),
    );
    const service = new FastTranscriptionService();
    await service.transcribe(smallPath, {
      language: 'en',
      signal: stageAbort.signal,
    });
    expect(fetchMock.mock.calls[0][1].signal).toBe(stageAbort.signal);

    // Without one the request is sent exactly as before.
    fetchMock.mockResolvedValueOnce(
      jsonResponse(200, { combinedPhrases: [{ text: 'Good afternoon.' }] }),
    );
    await service.transcribe(smallPath, { language: 'en' });
    expect(fetchMock.mock.calls[1][1].signal).toBeUndefined();
  });

  it('says a cancelled request was cancelled, not that the network failed', async () => {
    const stageAbort = new AbortController();
    fetchMock.mockImplementationOnce(async () => {
      stageAbort.abort();
      throw new DOMException('This operation was aborted', 'AbortError');
    });
    const service = new FastTranscriptionService();
    await expect(
      service.transcribe(smallPath, {
        language: 'en',
        signal: stageAbort.signal,
      }),
    ).rejects.toThrow('was cancelled before it finished');
  });

  it('rejects oversized files with a permanent errorClass', async () => {
    const oversizedPath = path.join(workDir, 'oversized.wav');
    const handle = await fs.promises.open(oversizedPath, 'w');
    await handle.truncate(FAST_TRANSCRIPTION_MAX_SIZE + 1);
    await handle.close();
    const service = new FastTranscriptionService();
    await expect(
      service.transcribe(oversizedPath, { language: 'so' }),
    ).rejects.toMatchObject({ errorClass: 'permanent' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('prefers AZURE_SPEECH_ENDPOINT over the OpenAI account endpoint', async () => {
    mockEnv.AZURE_SPEECH_ENDPOINT =
      'https://speech-only.cognitiveservices.azure.com/';
    fetchMock.mockResolvedValueOnce(jsonResponse(200, { combinedPhrases: [] }));
    await new FastTranscriptionService().transcribe(smallPath, {
      language: 'so',
    });
    expect(fetchMock.mock.calls[0][0]).toMatch(
      /^https:\/\/speech-only\.cognitiveservices\.azure\.com\/speechtotext\//,
    );
  });

  it('is unavailable without an endpoint and does not call the API', async () => {
    delete mockEnv.AZURE_OPENAI_ENDPOINT;
    const service = new FastTranscriptionService();
    expect(service.isAvailable()).toBe(false);
    await expect(
      service.transcribe(smallPath, { language: 'so' }),
    ).rejects.toMatchObject({ errorClass: 'permanent' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a regional endpoint, which cannot accept Entra tokens', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockEnv.AZURE_SPEECH_ENDPOINT =
      'https://westeurope.api.cognitive.microsoft.com';
    expect(new FastTranscriptionService().isAvailable()).toBe(false);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  it('reports an identity that cannot get a token as permanent, without calling the API', async () => {
    tokenProvider.mockRejectedValueOnce(
      new Error('CredentialUnavailableError: no identity'),
    );
    await expect(
      new FastTranscriptionService().transcribe(smallPath, { language: 'so' }),
    ).rejects.toMatchObject({
      errorClass: 'permanent',
      message: expect.stringContaining('application identity'),
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  describe('speaker separation', () => {
    /**
     * A diarized response in the documented 2025-10-15 shape: `speaker` is a
     * 0-based integer per phrase, numbered in no particular order.
     */
    const interleaved = {
      durationMilliseconds: 9200,
      combinedPhrases: [
        {
          channel: 0,
          text: 'Good afternoon. Shall we start? Yes. The report first. Agreed.',
        },
      ],
      phrases: [
        {
          channel: 0,
          speaker: 1,
          offsetMilliseconds: 960,
          durationMilliseconds: 640,
          text: 'Good afternoon.',
          locale: 'en-US',
          confidence: 0.93616915,
        },
        {
          channel: 0,
          speaker: 1,
          offsetMilliseconds: 1800,
          durationMilliseconds: 900,
          text: 'Shall we start?',
          locale: 'en-US',
          confidence: 0.91,
        },
        {
          channel: 0,
          speaker: 0,
          offsetMilliseconds: 3100,
          durationMilliseconds: 1500,
          text: 'Yes. The report first.',
          locale: 'en-US',
          confidence: 0.88,
        },
        {
          channel: 0,
          speaker: 1,
          offsetMilliseconds: 5000,
          durationMilliseconds: 400,
          text: 'Agreed.',
          locale: 'en-US',
          confidence: 0.9,
        },
      ],
    };

    it('asks for diarization only when the option is set', async () => {
      fetchMock.mockImplementation(async () =>
        jsonResponse(200, { combinedPhrases: [{ text: 'Hello.' }] }),
      );
      const service = new FastTranscriptionService();

      await service.transcribe(smallPath, {
        language: 'en',
        separateSpeakers: true,
      });
      expect(
        JSON.parse(fetchMock.mock.calls[0][1].body.get('definition')),
      ).toEqual({
        locales: ['en-US', 'en-GB'],
        profanityFilterMode: 'None',
        diarization: { enabled: true, maxSpeakers: DIARIZATION_MAX_SPEAKERS },
      });

      // Off and absent both send the definition unchanged: no diarization key.
      await service.transcribe(smallPath, {
        language: 'en',
        separateSpeakers: false,
      });
      await service.transcribe(smallPath, { language: 'en' });
      for (const call of fetchMock.mock.calls.slice(1)) {
        expect(JSON.parse(call[1].body.get('definition'))).toEqual({
          locales: ['en-US', 'en-GB'],
          profanityFilterMode: 'None',
        });
      }
    });

    it('keeps the speaker hint inside the documented range', () => {
      expect(DIARIZATION_MAX_SPEAKERS_LIMIT).toBe(35);
      expect(DIARIZATION_MAX_SPEAKERS).toBeGreaterThanOrEqual(2);
      expect(DIARIZATION_MAX_SPEAKERS).toBeLessThanOrEqual(
        DIARIZATION_MAX_SPEAKERS_LIMIT,
      );
      expect(
        buildFastTranscriptionDefinition(['en-US'], true).diarization,
      ).toEqual({ enabled: true, maxSpeakers: DIARIZATION_MAX_SPEAKERS });
      expect(
        buildFastTranscriptionDefinition(['en-US'], false),
      ).not.toHaveProperty('diarization');
    });

    it('builds "Speaker N" paragraphs for interleaved speakers, numbered by first appearance', async () => {
      fetchMock.mockResolvedValueOnce(jsonResponse(200, interleaved));
      const transcript = await new FastTranscriptionService().transcribe(
        smallPath,
        { language: 'en', separateSpeakers: true },
      );
      // The service's speaker 1 spoke first, so it becomes "Speaker 1".
      expect(transcript).toBe(
        'Speaker 1: Good afternoon. Shall we start?\n\nSpeaker 2: Yes. The report first.\n\nSpeaker 1: Agreed.',
      );
    });

    it('orders phrases by their offset when the response is out of order', () => {
      const shuffled = {
        ...interleaved,
        phrases: [...interleaved.phrases].reverse(),
      };
      expect(buildFastTranscriptText(shuffled, true)).toBe(
        buildFastTranscriptText(interleaved, true),
      );
    });

    it('ignores speaker data when separation was not requested', () => {
      expect(buildFastTranscriptText(interleaved, false)).toBe(
        'Good afternoon. Shall we start? Yes. The report first. Agreed.',
      );
    });

    it('gives a single speaker no labels', () => {
      const dictation = {
        combinedPhrases: [{ text: 'Note to self. Buy a new stethoscope.' }],
        phrases: [
          { speaker: 0, offsetMilliseconds: 100, text: 'Note to self.' },
          {
            speaker: 0,
            offsetMilliseconds: 2100,
            text: 'Buy a new stethoscope.',
          },
        ],
      };
      expect(buildFastTranscriptText(dictation, true)).toBe(
        'Note to self. Buy a new stethoscope.',
      );
      // Same when the service sent no combined text.
      expect(
        buildFastTranscriptText({ phrases: dictation.phrases }, true),
      ).toBe('Note to self. Buy a new stethoscope.');
    });

    it('falls back to the combined text when a phrase has no speaker', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const noSpeakers = {
        combinedPhrases: [{ text: 'Good afternoon. Yes.' }],
        phrases: [
          { offsetMilliseconds: 960, text: 'Good afternoon.' },
          { offsetMilliseconds: 3100, text: 'Yes.' },
        ],
      };
      expect(buildFastTranscriptText(noSpeakers, true)).toBe(
        'Good afternoon. Yes.',
      );
      // One attributed phrase among unattributed ones is not enough either.
      const partial = {
        ...noSpeakers,
        phrases: [
          { speaker: 0, offsetMilliseconds: 960, text: 'Good afternoon.' },
          { offsetMilliseconds: 3100, text: 'Yes.' },
          { speaker: 1, offsetMilliseconds: 4000, text: 'Fine.' },
        ],
      };
      expect(buildFastTranscriptText(partial, true)).toBe(
        'Good afternoon. Yes.',
      );
      // A non-integer speaker is not speaker data.
      expect(
        buildFastTranscriptText(
          {
            ...noSpeakers,
            phrases: [
              { speaker: 0.5, text: 'Good afternoon.' },
              { speaker: 1, text: 'Yes.' },
            ],
          },
          true,
        ),
      ).toBe('Good afternoon. Yes.');
      expect(warn).toHaveBeenCalledTimes(3);
      warn.mockRestore();
    });

    it('returns the combined text, or nothing, for empty phrases', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(
        buildFastTranscriptText(
          { combinedPhrases: [{ text: 'Hello.' }], phrases: [] },
          true,
        ),
      ).toBe('Hello.');
      expect(buildFastTranscriptText({ phrases: [] }, true)).toBe('');
      expect(buildFastTranscriptText({}, true)).toBe('');
      // Silence is not an anomaly worth a warning.
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it('keeps phrase order when offsets are missing', () => {
      expect(
        buildFastTranscriptText(
          {
            phrases: [
              { speaker: 4, text: 'First.' },
              { speaker: 2, offsetMilliseconds: 10, text: 'Second.' },
            ],
          },
          true,
        ),
      ).toBe('Speaker 1: First.\n\nSpeaker 2: Second.');
    });
  });
});
