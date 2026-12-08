/**
 * Tests for the FileProcessor audio/video branch.
 *
 * The document branch is covered by FileProcessor.test.ts; this file covers
 * the A/V branch (FileProcessor.ts:226-474) which had zero coverage and was
 * the direct culprit of issue #90: an uploaded `.m4v` was never routed here
 * because the extension allowlist omitted it, so it fell through to the
 * document branch and surfaced a generic "unable to process the uploaded
 * file" error. After the allowlist fix (Part 1), `.m4v` now reaches this
 * branch and is transcribed via FFmpeg audio extraction → Whisper.
 *
 * Also locks the three user-facing error messages emitted by
 * StandardChatHandler when file processing fails, by asserting the exact
 * error message strings the FileProcessor re-throws.
 */
import { FileProcessingService } from '@/lib/services/chat/FileProcessingService';
import { FileProcessor } from '@/lib/services/chat/processors/FileProcessor';
import { InputValidator } from '@/lib/services/chat/validators/InputValidator';
import {
  SPEAKER_SEPARATION_MAX_DURATION_SECONDS,
  SPEAKER_SEPARATION_MAX_SIZE,
  maxSeparableDurationSeconds,
} from '@/lib/services/transcription/speakerSeparationGate';

import { loadDocument } from '@/lib/utils/server/file/fileHandling';

import { MessageType } from '@/types/chat';

import { createTestChatContext } from '../testUtils';

import { beforeEach, describe, expect, it, vi } from 'vitest';

// --- Mocks ---------------------------------------------------------------

// Document-branch modules are imported by FileProcessor at module load but
// must never be reached from the A/V branch; mock them so they throw if called.
vi.mock('@/lib/utils/server/file/fileHandling', () => ({
  loadDocument: vi
    .fn()
    .mockRejectedValue(
      new Error('loadDocument should not be called for A/V files'),
    ),
}));

vi.mock('@/lib/utils/app/stream/documentSummary', () => ({
  estimateCharsPerToken: vi.fn(),
  calculateChunkConfig: vi.fn(),
  summarizeDocumentForQuery: vi.fn(),
}));

// FFmpeg availability + audio extraction. Programmable per test.
const extractorMocks = vi.hoisted(() => ({
  extractAudioFromVideo: vi.fn(),
  isFFmpegAvailable: vi.fn().mockResolvedValue(true),
}));

vi.mock('@/lib/utils/server/audio/audioExtractor', () => extractorMocks);

// Magic-byte signature validation. Programmable per test (detectedType).
const validationMocks = vi.hoisted(() => ({
  validateBufferSignature: vi.fn(),
}));

vi.mock('@/lib/utils/server/file/fileValidation', () => validationMocks);

// Transcription service factory (Whisper sync path).
const whisperMocks = vi.hoisted(() => ({
  transcribe: vi.fn(),
}));

vi.mock('@/lib/services/transcriptionService', () => ({
  TranscriptionServiceFactory: {
    getTranscriptionService: vi.fn().mockReturnValue({
      transcribe: whisperMocks.transcribe,
    }),
    getServiceTypeForFileSize: vi.fn(),
  },
}));

// Chunked transcription service (>25MB path).
const chunkedMocks = vi.hoisted(() => ({
  startJob: vi.fn(),
  isAvailable: vi.fn().mockReturnValue(true),
}));

vi.mock('@/lib/services/transcription/chunkedTranscriptionService', () => ({
  getChunkedTranscriptionService: vi.fn().mockReturnValue({
    startJob: chunkedMocks.startJob,
    isAvailable: chunkedMocks.isAvailable,
  }),
}));

// Azure Speech fast transcription (user-selected engine).
const fastMocks = vi.hoisted(() => ({
  transcribe: vi.fn(),
  isAvailable: vi.fn().mockReturnValue(true),
}));

vi.mock('@/lib/services/transcription/fastTranscriptionService', () => ({
  FAST_TRANSCRIPTION_MAX_SIZE: 500 * 1024 * 1024,
  getFastTranscriptionService: vi.fn().mockReturnValue(fastMocks),
}));

// ffprobe duration, read by the speaker-separation gate. A real probe would
// fail on these paths; the default is a 30 minute recording.
const durationMocks = vi.hoisted(() => ({
  getAudioDuration: vi.fn(),
}));
vi.mock('@/lib/utils/server/audio/audioSplitter', () => durationMocks);

// Daily transcription minutes: allowed by default, as with no policy.
const budgetMocks = vi.hoisted(() => ({
  guardTranscriptionMinutes: vi.fn(),
}));
vi.mock('@/lib/services/limits/transcriptionBudget', () => budgetMocks);

// Observability logger (fire-and-forget; must resolve).
vi.mock('@/lib/services/observability', () => ({
  getAzureMonitorLogger: vi.fn().mockReturnValue({
    logTranscriptionSuccess: vi.fn().mockResolvedValue(undefined),
    logTranscriptionQueued: vi.fn().mockResolvedValue(undefined),
    logTranscriptionError: vi.fn().mockResolvedValue(undefined),
    logFileError: vi.fn().mockResolvedValue(undefined),
  }),
}));

// Blob (image base64 conversion — not reached in A/V-only contexts, but
// imported by FileProcessor).
vi.mock('@/lib/utils/server/blob/blob', () => ({
  getBlobBase64String: vi.fn(),
}));

// Session-scoped blob client for chunked job state; the chunked path passes
// it as startJob's first argument.
const fakeJobStateStorage = vi.hoisted(() => ({ fake: 'blob-storage' }));
vi.mock('@/lib/services/blobStorageFactory', () => ({
  createBlobStorageClient: vi.fn().mockReturnValue(fakeJobStateStorage),
}));

// fs: real fs.promises.stat is used by FileProcessor to get file sizes; mock
// it to return a controllable size. The download/read/cleanup use the
// FileProcessingService mock below.
const fsMocks = vi.hoisted(() => ({
  stat: vi.fn().mockResolvedValue({ size: 1024 * 1024 }),
}));

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    default: {
      ...actual,
      promises: {
        ...actual.promises,
        stat: fsMocks.stat,
      },
    },
  };
});

const mockLoadDocument = vi.mocked(loadDocument);

// --- Helpers --------------------------------------------------------------

function makeProcessor(fileBuffer: Buffer = Buffer.from('fake-audio')) {
  const mockFileService = {
    getTempFilePath: vi.fn((url: string) => {
      const id = url.split('/').pop();
      return [id, `/tmp/${id}`];
    }),
    getFileSize: vi.fn(async () => 1024 * 1024),
    downloadFile: vi.fn(async () => {}),
    readFile: vi.fn(async () => fileBuffer),
    cleanupFile: vi.fn(async () => {}),
  };
  const mockValidator = { validateFileSize: vi.fn(async () => {}) };
  const processor = new FileProcessor(
    mockFileService as unknown as FileProcessingService,
    mockValidator as unknown as InputValidator,
  );
  return { processor, mockFileService };
}

function audioContext(
  filename: string,
  url?: string,
  language?: string,
  engine?: 'whisper' | 'azureSpeech',
  separateSpeakers?: boolean,
) {
  return createTestChatContext({
    hasFiles: true,
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Transcribe this' },
          {
            type: 'file_url',
            url: url ?? `https://blob.com/${filename}`,
            originalFilename: filename,
            transcriptionLanguage: language,
            transcriptionEngine: engine,
            ...(separateSpeakers !== undefined && { separateSpeakers }),
          },
        ],
        messageType: MessageType.FILE,
      },
    ],
  });
}

// --- Tests ----------------------------------------------------------------

describe('FileProcessor A/V branch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    extractorMocks.isFFmpegAvailable.mockResolvedValue(true);
    fsMocks.stat.mockResolvedValue({ size: 1024 * 1024 });
    validationMocks.validateBufferSignature.mockReturnValue({
      isValid: true,
      detectedType: 'video',
      detectedFormat: 'mp4',
      expectedType: 'any',
      confidence: 'high',
    });
    mockLoadDocument.mockRejectedValue(
      new Error('loadDocument should not be called for A/V files'),
    );
    durationMocks.getAudioDuration.mockResolvedValue(30 * 60);
    budgetMocks.guardTranscriptionMinutes.mockResolvedValue({ allowed: true });
  });

  it.each(['ht', 'so', 'haw'])(
    'preserves %s metadata for synchronous transcription',
    async (language) => {
      validationMocks.validateBufferSignature.mockReturnValue({
        isValid: true,
        detectedType: 'audio',
        detectedFormat: 'mp3',
      });
      whisperMocks.transcribe.mockResolvedValue('spoken content');
      const { processor } = makeProcessor();
      const result = await processor.execute(
        audioContext('audio.mp3', undefined, language),
      );
      expect(whisperMocks.transcribe).toHaveBeenCalledWith('/tmp/audio.mp3', {
        language,
        prompt: undefined,
      });
      expect(result.processedContent?.transcripts?.[0]).toEqual({
        filename: 'audio.mp3',
        transcript: 'spoken content',
        languageMetadata: { language, officiallySupported: false },
      });
    },
  );

  it.each(['ht', 'so', 'haw'])(
    'preserves %s metadata for chunked transcription',
    async (language) => {
      validationMocks.validateBufferSignature.mockReturnValue({
        isValid: true,
        detectedType: 'audio',
        detectedFormat: 'mp3',
      });
      fsMocks.stat.mockResolvedValue({ size: 30 * 1024 * 1024 });
      chunkedMocks.startJob.mockResolvedValue({
        jobId: 'job-1',
        totalChunks: 2,
      });
      const { processor } = makeProcessor();
      const result = await processor.execute(
        audioContext('audio.mp3', undefined, language),
      );
      expect(chunkedMocks.startJob).toHaveBeenCalledWith(
        fakeJobStateStorage,
        '/tmp/audio.mp3',
        'audio.mp3',
        expect.any(String),
        { language, prompt: undefined },
      );
      const metadata = { language, officiallySupported: false };
      expect(
        result.processedContent?.transcripts?.[0].languageMetadata,
      ).toEqual(metadata);
      expect(
        result.processedContent?.pendingTranscriptions?.[0].languageMetadata,
      ).toEqual(metadata);
    },
  );

  describe('engine selection (azureSpeech)', () => {
    beforeEach(() => {
      validationMocks.validateBufferSignature.mockReturnValue({
        isValid: true,
        detectedType: 'audio',
        detectedFormat: 'mp3',
      });
      fastMocks.isAvailable.mockReturnValue(true);
    });

    it('routes a mapped language to Azure Speech with native metadata', async () => {
      fastMocks.transcribe.mockResolvedValue('qoraal Soomaali ah');
      const { processor } = makeProcessor();
      const result = await processor.execute(
        audioContext('audio.mp3', undefined, 'so', 'azureSpeech'),
      );
      expect(fastMocks.transcribe).toHaveBeenCalledWith('/tmp/audio.mp3', {
        language: 'so',
      });
      expect(whisperMocks.transcribe).not.toHaveBeenCalled();
      expect(result.processedContent?.transcripts?.[0]).toEqual({
        filename: 'audio.mp3',
        transcript: 'qoraal Soomaali ah',
        languageMetadata: {
          language: 'so',
          officiallySupported: true,
          engine: 'azureSpeech',
        },
      });
    });

    it('handles large files without chunking (fast API cap is 500MB)', async () => {
      fsMocks.stat.mockResolvedValue({ size: 30 * 1024 * 1024 });
      fastMocks.transcribe.mockResolvedValue('long transcript');
      const { processor } = makeProcessor();
      const result = await processor.execute(
        audioContext('long.mp3', undefined, 'so', 'azureSpeech'),
      );
      expect(fastMocks.transcribe).toHaveBeenCalled();
      expect(chunkedMocks.startJob).not.toHaveBeenCalled();
      expect(result.processedContent?.transcripts?.[0].transcript).toBe(
        'long transcript',
      );
    });

    it('falls back to Whisper when the language has no Speech locale', async () => {
      whisperMocks.transcribe.mockResolvedValue('kreyòl transcript');
      const { processor } = makeProcessor();
      const result = await processor.execute(
        audioContext('audio.mp3', undefined, 'ht', 'azureSpeech'),
      );
      expect(fastMocks.transcribe).not.toHaveBeenCalled();
      expect(whisperMocks.transcribe).toHaveBeenCalledWith('/tmp/audio.mp3', {
        language: 'ht',
        prompt: undefined,
      });
      // Metadata reflects the engine actually used: the Whisper caution stays.
      expect(
        result.processedContent?.transcripts?.[0].languageMetadata,
      ).toEqual({ language: 'ht', officiallySupported: false });
    });

    it('falls back to Whisper when Azure Speech is not configured', async () => {
      fastMocks.isAvailable.mockReturnValue(false);
      whisperMocks.transcribe.mockResolvedValue('fallback transcript');
      const { processor } = makeProcessor();
      const result = await processor.execute(
        audioContext('audio.mp3', undefined, 'so', 'azureSpeech'),
      );
      expect(fastMocks.transcribe).not.toHaveBeenCalled();
      expect(whisperMocks.transcribe).toHaveBeenCalled();
      expect(
        result.processedContent?.transcripts?.[0].languageMetadata,
      ).toEqual({ language: 'so', officiallySupported: false });
    });
  });

  describe('speaker separation', () => {
    beforeEach(() => {
      validationMocks.validateBufferSignature.mockReturnValue({
        isValid: true,
        detectedType: 'audio',
        detectedFormat: 'mp3',
      });
      fastMocks.isAvailable.mockReturnValue(true);
    });

    const SPEAKER_TRANSCRIPT =
      'Speaker 1: Good afternoon.\n\nSpeaker 2: Yes. The report first.';

    it('passes the option to Azure Speech and stores the paragraphs untouched', async () => {
      fastMocks.transcribe.mockResolvedValue(SPEAKER_TRANSCRIPT);
      const { processor } = makeProcessor();
      const result = await processor.execute(
        audioContext('meeting.mp3', undefined, 'en', 'azureSpeech', true),
      );
      expect(fastMocks.transcribe).toHaveBeenCalledWith('/tmp/meeting.mp3', {
        language: 'en',
        separateSpeakers: true,
      });
      // No notice: separation ran. Blank lines between speakers survive.
      expect(result.processedContent?.transcripts?.[0]).toEqual({
        filename: 'meeting.mp3',
        transcript: SPEAKER_TRANSCRIPT,
        languageMetadata: {
          language: 'en',
          officiallySupported: true,
          engine: 'azureSpeech',
        },
      });
    });

    it('selects Azure Speech by itself, without an engine choice', async () => {
      fastMocks.transcribe.mockResolvedValue(SPEAKER_TRANSCRIPT);
      const { processor } = makeProcessor();
      await processor.execute(
        audioContext('meeting.mp3', undefined, 'en', undefined, true),
      );
      expect(fastMocks.transcribe).toHaveBeenCalledWith('/tmp/meeting.mp3', {
        language: 'en',
        separateSpeakers: true,
      });
      expect(whisperMocks.transcribe).not.toHaveBeenCalled();
    });

    it('does not send the option, or change engine, when it is off', async () => {
      fastMocks.transcribe.mockResolvedValue('plain');
      whisperMocks.transcribe.mockResolvedValue('plain');
      const { processor } = makeProcessor();
      await processor.execute(
        audioContext('audio.mp3', undefined, 'en', 'azureSpeech', false),
      );
      expect(fastMocks.transcribe).toHaveBeenCalledWith('/tmp/audio.mp3', {
        language: 'en',
      });
      // Off without an engine choice stays on the default engine, no notice.
      fastMocks.transcribe.mockClear();
      const result = await processor.execute(
        audioContext('audio.mp3', undefined, 'en', undefined, false),
      );
      expect(fastMocks.transcribe).not.toHaveBeenCalled();
      expect(
        result.processedContent?.transcripts?.[0].languageMetadata,
      ).toEqual({ language: 'en', officiallySupported: true });
    });

    it('says no language was chosen when Whisper transcribed instead', async () => {
      whisperMocks.transcribe.mockResolvedValue('plain transcript');
      const { processor } = makeProcessor();
      const result = await processor.execute(
        audioContext('meeting.mp3', undefined, undefined, 'azureSpeech', true),
      );
      expect(fastMocks.transcribe).not.toHaveBeenCalled();
      expect(whisperMocks.transcribe).toHaveBeenCalledWith('/tmp/meeting.mp3', {
        language: undefined,
        prompt: undefined,
      });
      expect(
        result.processedContent?.transcripts?.[0].languageMetadata,
      ).toEqual({
        language: '',
        officiallySupported: true,
        speakerSeparationUnavailable: 'noLanguage',
      });
    });

    it('says the language is not covered, without probing the recording', async () => {
      whisperMocks.transcribe.mockResolvedValue('plain transcript');
      const { processor } = makeProcessor();
      // Haitian Creole has no Azure Speech locale. The UI never offers the
      // option for it; a request can still carry both.
      const result = await processor.execute(
        audioContext('meeting.mp3', undefined, 'ht', undefined, true),
      );
      expect(fastMocks.transcribe).not.toHaveBeenCalled();
      expect(durationMocks.getAudioDuration).not.toHaveBeenCalled();
      expect(
        result.processedContent?.transcripts?.[0].languageMetadata,
      ).toEqual({
        language: 'ht',
        officiallySupported: false,
        speakerSeparationUnavailable: 'unsupportedLanguage',
      });
    });

    it('says Azure Speech is not configured, keeping the language caution truthful', async () => {
      fastMocks.isAvailable.mockReturnValue(false);
      whisperMocks.transcribe.mockResolvedValue('fallback transcript');
      const { processor } = makeProcessor();
      const result = await processor.execute(
        audioContext('meeting.mp3', undefined, 'so', 'azureSpeech', true),
      );
      expect(whisperMocks.transcribe).toHaveBeenCalled();
      expect(
        result.processedContent?.transcripts?.[0].languageMetadata,
      ).toEqual({
        language: 'so',
        officiallySupported: false,
        speakerSeparationUnavailable: 'notConfigured',
      });
    });

    it('keeps the notice off a running chunked job and on its pending record', async () => {
      fastMocks.isAvailable.mockReturnValue(false);
      fsMocks.stat.mockResolvedValue({ size: 30 * 1024 * 1024 });
      chunkedMocks.startJob.mockResolvedValue({
        jobId: 'job-456',
        totalChunks: 2,
      });
      const { processor } = makeProcessor();
      const result = await processor.execute(
        audioContext('meeting.mp3', undefined, 'en', 'azureSpeech', true),
      );
      // Applied when the job completes (useTranscriptionPolling).
      expect(
        result.processedContent?.pendingTranscriptions?.[0].languageMetadata,
      ).toEqual({
        language: 'en',
        officiallySupported: true,
        speakerSeparationUnavailable: 'notConfigured',
      });
      // The placeholder is not a transcript yet: "transcribed without
      // speaker labels" would be untrue while it runs and if it fails.
      expect(result.processedContent?.transcripts?.[0]).toEqual({
        filename: 'meeting.mp3',
        transcript: '[Transcription in progress: meeting.mp3]',
        languageMetadata: { language: 'en', officiallySupported: true },
      });
    });

    describe('size and duration limits', () => {
      it('separates speakers at the size limit and not one byte over', async () => {
        fastMocks.transcribe.mockResolvedValue(SPEAKER_TRANSCRIPT);
        chunkedMocks.startJob.mockResolvedValue({
          jobId: 'job-size',
          totalChunks: 12,
        });
        const { processor } = makeProcessor();

        fsMocks.stat.mockResolvedValue({ size: SPEAKER_SEPARATION_MAX_SIZE });
        const atLimit = await processor.execute(
          audioContext('meeting.mp3', undefined, 'en', undefined, true),
        );
        expect(fastMocks.transcribe).toHaveBeenCalledTimes(1);
        expect(chunkedMocks.startJob).not.toHaveBeenCalled();
        expect(
          atLimit.processedContent?.transcripts?.[0].languageMetadata,
        ).toEqual({
          language: 'en',
          officiallySupported: true,
          engine: 'azureSpeech',
        });

        fastMocks.transcribe.mockClear();
        fsMocks.stat.mockResolvedValue({
          size: SPEAKER_SEPARATION_MAX_SIZE + 1,
        });
        const over = await processor.execute(
          audioContext('meeting.mp3', undefined, 'en', undefined, true),
        );
        expect(fastMocks.transcribe).not.toHaveBeenCalled();
        expect(chunkedMocks.startJob).toHaveBeenCalledTimes(1);
        expect(
          over.processedContent?.pendingTranscriptions?.[0].languageMetadata,
        ).toEqual({
          language: 'en',
          officiallySupported: true,
          speakerSeparationUnavailable: 'tooLarge',
        });
      });

      it('separates speakers at the duration limit and not a second over', async () => {
        fastMocks.transcribe.mockResolvedValue(SPEAKER_TRANSCRIPT);
        whisperMocks.transcribe.mockResolvedValue('plain transcript');
        const { processor } = makeProcessor();

        durationMocks.getAudioDuration.mockResolvedValue(
          SPEAKER_SEPARATION_MAX_DURATION_SECONDS,
        );
        await processor.execute(
          audioContext('meeting.mp3', undefined, 'en', undefined, true),
        );
        expect(fastMocks.transcribe).toHaveBeenCalledTimes(1);
        expect(whisperMocks.transcribe).not.toHaveBeenCalled();

        fastMocks.transcribe.mockClear();
        durationMocks.getAudioDuration.mockResolvedValue(
          SPEAKER_SEPARATION_MAX_DURATION_SECONDS + 1,
        );
        const over = await processor.execute(
          audioContext('meeting.mp3', undefined, 'en', undefined, true),
        );
        expect(fastMocks.transcribe).not.toHaveBeenCalled();
        expect(
          over.processedContent?.transcripts?.[0].languageMetadata,
        ).toEqual({
          language: 'en',
          officiallySupported: true,
          speakerSeparationUnavailable: 'tooLong',
        });
      });

      it('sends a recording that cannot finish in the stage budget to the chunked job', async () => {
        fastMocks.transcribe.mockResolvedValue(SPEAKER_TRANSCRIPT);
        chunkedMocks.startJob.mockResolvedValue({
          jobId: 'job-long',
          totalChunks: 4,
        });
        fsMocks.stat.mockResolvedValue({ size: 80 * 1024 * 1024 });
        const { processor } = makeProcessor();
        const stageBudgetMs = 180_000;
        // Half and double of what fits, so the wall clock cannot decide.
        const fits = maxSeparableDurationSeconds(stageBudgetMs);
        const withDeadline = (): ReturnType<typeof audioContext> => ({
          ...audioContext('meeting.mp3', undefined, 'en', undefined, true),
          stageDeadline: Date.now() + stageBudgetMs,
        });

        durationMocks.getAudioDuration.mockResolvedValue(fits / 2);
        await processor.execute(withDeadline());
        expect(fastMocks.transcribe).toHaveBeenCalledTimes(1);
        expect(chunkedMocks.startJob).not.toHaveBeenCalled();

        fastMocks.transcribe.mockClear();
        // A 90 minute meeting: under the 2 hour limit, over the budget.
        durationMocks.getAudioDuration.mockResolvedValue(90 * 60);
        expect(90 * 60).toBeGreaterThan(fits);
        expect(90 * 60).toBeLessThan(SPEAKER_SEPARATION_MAX_DURATION_SECONDS);
        const long = await processor.execute(withDeadline());
        expect(fastMocks.transcribe).not.toHaveBeenCalled();
        expect(chunkedMocks.startJob).toHaveBeenCalledTimes(1);
        expect(
          long.processedContent?.pendingTranscriptions?.[0].languageMetadata,
        ).toEqual({
          language: 'en',
          officiallySupported: true,
          speakerSeparationUnavailable: 'tooLong',
        });
      });

      it('still separates speakers when the recording cannot be measured', async () => {
        fastMocks.transcribe.mockResolvedValue(SPEAKER_TRANSCRIPT);
        durationMocks.getAudioDuration.mockRejectedValue(
          new Error('FFprobe is not available. Required for audio splitting.'),
        );
        const { processor } = makeProcessor();
        const result = await processor.execute(
          audioContext('meeting.mp3', undefined, 'en', undefined, true),
        );
        expect(fastMocks.transcribe).toHaveBeenCalledTimes(1);
        expect(result.processedContent?.transcripts?.[0].transcript).toBe(
          SPEAKER_TRANSCRIPT,
        );
      });

      it('falls back to the selected Azure Speech engine, with the notice', async () => {
        fastMocks.transcribe.mockResolvedValue('plain azure transcript');
        durationMocks.getAudioDuration.mockResolvedValue(
          SPEAKER_SEPARATION_MAX_DURATION_SECONDS + 1,
        );
        const { processor } = makeProcessor();
        const result = await processor.execute(
          audioContext('meeting.mp3', undefined, 'en', 'azureSpeech', true),
        );
        // The user's own engine choice is honoured, without diarization.
        expect(fastMocks.transcribe).toHaveBeenCalledTimes(1);
        expect(fastMocks.transcribe.mock.calls[0][1]).not.toHaveProperty(
          'separateSpeakers',
        );
        expect(
          result.processedContent?.transcripts?.[0].languageMetadata,
        ).toEqual({
          language: 'en',
          officiallySupported: true,
          engine: 'azureSpeech',
          speakerSeparationUnavailable: 'tooLong',
        });
      });
    });

    describe('a request the service fails', () => {
      const rejection = (): Error =>
        Object.assign(
          new Error(
            'Error transcribing with Azure Speech: Audio transcription rejected (400): AudioLengthLimitExceeded',
          ),
          { errorClass: 'permanent' },
        );

      it('falls back to Whisper with the notice instead of failing the turn', async () => {
        fastMocks.transcribe.mockRejectedValue(rejection());
        whisperMocks.transcribe.mockResolvedValue('plain transcript');
        const { processor } = makeProcessor();
        const result = await processor.execute(
          audioContext('meeting.mp3', undefined, 'en', undefined, true),
        );
        expect(result.errors ?? []).toHaveLength(0);
        expect(result.processedContent?.transcripts).toEqual([
          {
            filename: 'meeting.mp3',
            transcript: 'plain transcript',
            languageMetadata: {
              language: 'en',
              officiallySupported: true,
              speakerSeparationUnavailable: 'serviceFailed',
            },
          },
        ]);
      });

      it('falls back to the chunked job for a recording over the Whisper size', async () => {
        fastMocks.transcribe.mockRejectedValue(rejection());
        fsMocks.stat.mockResolvedValue({ size: 30 * 1024 * 1024 });
        chunkedMocks.startJob.mockResolvedValue({
          jobId: 'job-789',
          totalChunks: 2,
        });
        const { processor } = makeProcessor();
        const result = await processor.execute(
          audioContext('meeting.mp3', undefined, 'en', undefined, true),
        );
        expect(result.errors ?? []).toHaveLength(0);
        expect(
          result.processedContent?.pendingTranscriptions?.[0],
        ).toMatchObject({
          jobId: 'job-789',
          languageMetadata: { speakerSeparationUnavailable: 'serviceFailed' },
        });
      });

      it('retries the chosen Azure Speech engine without separation before Whisper', async () => {
        fastMocks.transcribe
          .mockRejectedValueOnce(rejection())
          .mockResolvedValueOnce('azure plain transcript');
        whisperMocks.transcribe.mockResolvedValue('plain transcript');
        const { processor } = makeProcessor();
        const result = await processor.execute(
          audioContext('meeting.mp3', undefined, 'en', 'azureSpeech', true),
        );
        expect(result.errors ?? []).toHaveLength(0);
        expect(whisperMocks.transcribe).not.toHaveBeenCalled();
        expect(fastMocks.transcribe).toHaveBeenCalledTimes(2);
        expect(fastMocks.transcribe.mock.calls[0][1]).toMatchObject({
          separateSpeakers: true,
        });
        expect(fastMocks.transcribe.mock.calls[1][1]).not.toHaveProperty(
          'separateSpeakers',
        );
        expect(result.processedContent?.transcripts?.[0]).toMatchObject({
          transcript: 'azure plain transcript',
          languageMetadata: {
            engine: 'azureSpeech',
            speakerSeparationUnavailable: 'serviceFailed',
          },
        });
      });

      it('fails the turn when the chosen engine also fails without separation', async () => {
        fastMocks.transcribe.mockRejectedValue(rejection());
        whisperMocks.transcribe.mockResolvedValue('plain transcript');
        const { processor } = makeProcessor();
        const result = await processor.execute(
          audioContext('meeting.mp3', undefined, 'en', 'azureSpeech', true),
        );
        expect(fastMocks.transcribe).toHaveBeenCalledTimes(2);
        expect(whisperMocks.transcribe).not.toHaveBeenCalled();
        expect(result.errors?.[0].message).toContain(
          'AudioLengthLimitExceeded',
        );
      });

      it('still fails a plain Azure Speech request, which has no fallback', async () => {
        fastMocks.transcribe.mockRejectedValue(rejection());
        whisperMocks.transcribe.mockResolvedValue('plain transcript');
        const { processor } = makeProcessor();
        const result = await processor.execute(
          audioContext('audio.mp3', undefined, 'en', 'azureSpeech', false),
        );
        expect(whisperMocks.transcribe).not.toHaveBeenCalled();
        expect(result.errors?.[0].message).toContain(
          'AudioLengthLimitExceeded',
        );
        expect(result.processedContent?.transcripts ?? []).toHaveLength(0);
      });

      it('does not fall back when the stage itself was cancelled', async () => {
        const stageAbort = new AbortController();
        fastMocks.transcribe.mockImplementation(async () => {
          stageAbort.abort();
          throw new Error(
            'Azure Speech transcription was cancelled before it finished.',
          );
        });
        const { processor } = makeProcessor();
        const result = await processor.execute({
          ...audioContext('meeting.mp3', undefined, 'en', undefined, true),
          stageSignal: stageAbort.signal,
        });
        // The request was given the signal that cancels it.
        expect(fastMocks.transcribe.mock.calls[0][1].signal).toBe(
          stageAbort.signal,
        );
        expect(whisperMocks.transcribe).not.toHaveBeenCalled();
        expect(chunkedMocks.startJob).not.toHaveBeenCalled();
        expect(result.errors?.[0].message).toContain('cancelled');
      });
    });
  });

  describe('reserved transcription minutes', () => {
    const release = vi.fn(async () => {});

    beforeEach(() => {
      release.mockClear();
      validationMocks.validateBufferSignature.mockReturnValue({
        isValid: true,
        detectedType: 'audio',
        detectedFormat: 'mp3',
      });
      fastMocks.isAvailable.mockReturnValue(true);
      budgetMocks.guardTranscriptionMinutes.mockResolvedValue({
        allowed: true,
        release,
      });
    });

    it('keeps the minutes of a recording that was transcribed', async () => {
      whisperMocks.transcribe.mockResolvedValue('spoken content');
      const { processor } = makeProcessor();
      await processor.execute(audioContext('audio.mp3', undefined, 'en'));
      expect(budgetMocks.guardTranscriptionMinutes).toHaveBeenCalledTimes(1);
      expect(release).not.toHaveBeenCalled();
    });

    it('keeps the minutes once a chunked job has started', async () => {
      fsMocks.stat.mockResolvedValue({ size: 30 * 1024 * 1024 });
      chunkedMocks.startJob.mockResolvedValue({
        jobId: 'job-1',
        totalChunks: 2,
      });
      const { processor } = makeProcessor();
      await processor.execute(audioContext('audio.mp3', undefined, 'en'));
      expect(release).not.toHaveBeenCalled();
    });

    it('keeps them, once, when a failed separation falls back to Whisper', async () => {
      fastMocks.transcribe.mockRejectedValue(new Error('rejected (400)'));
      whisperMocks.transcribe.mockResolvedValue('plain transcript');
      const { processor } = makeProcessor();
      await processor.execute(
        audioContext('meeting.mp3', undefined, 'en', undefined, true),
      );
      expect(budgetMocks.guardTranscriptionMinutes).toHaveBeenCalledTimes(1);
      expect(release).not.toHaveBeenCalled();
    });

    it.each([
      ['Whisper', undefined],
      ['Azure Speech', 'azureSpeech' as const],
    ])('gives them back when %s fails', async (_name, engine) => {
      const failure = new Error('transcription service unavailable');
      whisperMocks.transcribe.mockRejectedValue(failure);
      fastMocks.transcribe.mockRejectedValue(failure);
      const { processor } = makeProcessor();
      const result = await processor.execute(
        audioContext('audio.mp3', undefined, 'en', engine),
      );
      expect(result.errors?.length).toBeGreaterThan(0);
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('gives them back when the chunked job cannot start', async () => {
      fsMocks.stat.mockResolvedValue({ size: 30 * 1024 * 1024 });
      chunkedMocks.startJob.mockRejectedValue(new Error('split failed'));
      const { processor } = makeProcessor();
      await processor.execute(audioContext('audio.mp3', undefined, 'en'));
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('gives them back when the stage timed out while transcribing', async () => {
      const stageAbort = new AbortController();
      // The transcript arrives after the pipeline gave up on the stage, so
      // nobody receives it.
      whisperMocks.transcribe.mockImplementation(async () => {
        stageAbort.abort();
        return 'spoken content';
      });
      const { processor } = makeProcessor();
      await processor.execute({
        ...audioContext('audio.mp3', undefined, 'en'),
        stageSignal: stageAbort.signal,
      });
      expect(release).toHaveBeenCalledTimes(1);
    });

    it('has nothing to give back when the limit denied the recording', async () => {
      budgetMocks.guardTranscriptionMinutes.mockResolvedValue({
        allowed: false,
        message: 'Daily transcription limit reached (60/60 minutes used).',
      });
      const { processor } = makeProcessor();
      const result = await processor.execute(
        audioContext('audio.mp3', undefined, 'en'),
      );
      expect(result.errors?.[0].message).toContain(
        'Daily transcription limit reached',
      );
      expect(whisperMocks.transcribe).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
    });
  });

  describe('small (≤25MB) video → extract → Whisper', () => {
    it('extracts audio from an .m4v and sends the extracted mp3 to Whisper', async () => {
      const extractedPath = '/tmp/clip.m4v_audio.mp3';
      extractorMocks.extractAudioFromVideo.mockResolvedValue({
        outputPath: extractedPath,
      });
      whisperMocks.transcribe.mockResolvedValue('Hello world');
      // Original file small; extracted audio also small (≤25MB).
      fsMocks.stat.mockResolvedValue({
        size: 2 * 1024 * 1024,
      } as any);

      const { processor, mockFileService } = makeProcessor();
      const result = await processor.execute(audioContext('clip.m4v'));

      // Extraction was invoked (m4v is not Whisper-native).
      expect(extractorMocks.extractAudioFromVideo).toHaveBeenCalledWith(
        '/tmp/clip.m4v',
      );
      // Whisper received the extracted audio path, not the original video.
      expect(whisperMocks.transcribe).toHaveBeenCalledWith(
        extractedPath,
        expect.objectContaining({ language: undefined, prompt: undefined }),
      );
      // Transcript is surfaced.
      expect(result.processedContent?.transcripts).toEqual([
        { filename: 'clip.m4v', transcript: 'Hello world' },
      ]);
      // Extracted audio is cleaned up.
      expect(mockFileService.cleanupFile).toHaveBeenCalledWith(extractedPath);
    });

    it('sends a Whisper-native .mp3 directly to Whisper without extraction', async () => {
      // .mp3 is audio AND Whisper-native → no extraction needed.
      validationMocks.validateBufferSignature.mockReturnValue({
        isValid: true,
        detectedType: 'audio',
        detectedFormat: 'mp3',
        expectedType: 'any',
        confidence: 'high',
      });
      whisperMocks.transcribe.mockResolvedValue('native transcript');
      fsMocks.stat.mockResolvedValue({
        size: 1024 * 1024,
      } as any);

      const { processor } = makeProcessor();
      const result = await processor.execute(audioContext('song.mp3'));

      expect(extractorMocks.extractAudioFromVideo).not.toHaveBeenCalled();
      expect(whisperMocks.transcribe).toHaveBeenCalledWith(
        '/tmp/song.mp3',
        expect.any(Object),
      );
      expect(result.processedContent?.transcripts).toEqual([
        { filename: 'song.mp3', transcript: 'native transcript' },
      ]);
    });

    it('extracts audio from a non-Whisper-native audio file (.ogg)', async () => {
      // .ogg is audio but Whisper doesn't accept it — must be transcoded.
      validationMocks.validateBufferSignature.mockReturnValue({
        isValid: true,
        detectedType: 'audio',
        detectedFormat: 'ogg',
        expectedType: 'any',
        confidence: 'high',
      });
      const extractedPath = '/tmp/song.ogg_audio.mp3';
      extractorMocks.extractAudioFromVideo.mockResolvedValue({
        outputPath: extractedPath,
      });
      whisperMocks.transcribe.mockResolvedValue('ogg transcript');
      fsMocks.stat.mockResolvedValue({
        size: 1024 * 1024,
      } as any);

      const { processor } = makeProcessor();
      await processor.execute(audioContext('song.ogg'));

      expect(extractorMocks.extractAudioFromVideo).toHaveBeenCalledWith(
        '/tmp/song.ogg',
      );
      expect(whisperMocks.transcribe).toHaveBeenCalledWith(
        extractedPath,
        expect.any(Object),
      );
    });
  });

  describe('large (>25MB) video → extract → chunked', () => {
    it('routes a >25MB .m4v to the chunked transcription service', async () => {
      const extractedPath = '/tmp/clip.m4v_audio.mp3';
      extractorMocks.extractAudioFromVideo.mockResolvedValue({
        outputPath: extractedPath,
      });
      chunkedMocks.startJob.mockResolvedValue({
        jobId: 'job-123',
        totalChunks: 4,
      });
      // FileProcessor calls fs.promises.stat three times in the extract path:
      // (1) original video, (2) extracted audio for logging, (3) extracted
      // audio for routing. The routing call (#3) determines Whisper vs chunked.
      fsMocks.stat
        .mockResolvedValueOnce({ size: 50 * 1024 * 1024 } as any) // (1) original video
        .mockResolvedValue({ size: 30 * 1024 * 1024 } as any); // (2)(3) extracted audio >25MB → chunked

      const { processor } = makeProcessor();
      const result = await processor.execute(audioContext('clip.m4v'));

      expect(extractorMocks.extractAudioFromVideo).toHaveBeenCalledWith(
        '/tmp/clip.m4v',
      );
      expect(chunkedMocks.startJob).toHaveBeenCalledWith(
        fakeJobStateStorage,
        extractedPath,
        'clip.m4v',
        'test-user-123',
        expect.objectContaining({ language: undefined, prompt: undefined }),
      );
      // Pending transcription is surfaced for client-side polling.
      expect(result.processedContent?.pendingTranscriptions).toEqual([
        {
          filename: 'clip.m4v',
          jobId: 'job-123',
          totalChunks: 4,
          jobType: 'chunked',
        },
      ]);
      // Placeholder transcript present for UI display.
      expect(result.processedContent?.transcripts).toEqual([
        {
          filename: 'clip.m4v',
          transcript: '[Transcription in progress: clip.m4v]',
        },
      ]);
    });

    // Size GROWTH across transcoding: extraction is a fixed 128kbps mp3, so a
    // small high-compression source (a long opus/ogg voice memo well under
    // 25MB) can inflate PAST the Whisper cap. Routing must key off the
    // post-extraction size, not the original — otherwise Whisper rejects the
    // oversized payload with a 413.
    it('routes a ≤25MB source whose EXTRACTED audio exceeds 25MB to chunked', async () => {
      const extractedPath = '/tmp/memo.opus_audio.mp3';
      extractorMocks.extractAudioFromVideo.mockResolvedValue({
        outputPath: extractedPath,
      });
      chunkedMocks.startJob.mockResolvedValue({
        jobId: 'job-456',
        totalChunks: 5,
      });
      // Audio (not video) content — extraction still required because opus
      // is not Whisper-native.
      validationMocks.validateBufferSignature.mockReturnValue({
        isValid: true,
        detectedType: 'audio',
        detectedFormat: 'ogg',
        expectedType: 'any',
        confidence: 'high',
      });
      fsMocks.stat
        .mockResolvedValueOnce({ size: 20 * 1024 * 1024 } as any) // (1) original: under the cap
        .mockResolvedValue({ size: 110 * 1024 * 1024 } as any); // (2)(3) extracted mp3: way over

      const { processor } = makeProcessor();
      const result = await processor.execute(audioContext('memo.opus'));

      expect(extractorMocks.extractAudioFromVideo).toHaveBeenCalledWith(
        '/tmp/memo.opus',
      );
      // Must NOT go to Whisper — the extracted mp3 is over the cap.
      expect(whisperMocks.transcribe).not.toHaveBeenCalled();
      expect(chunkedMocks.startJob).toHaveBeenCalledWith(
        fakeJobStateStorage,
        extractedPath,
        'memo.opus',
        'test-user-123',
        expect.anything(),
      );
      expect(result.processedContent?.pendingTranscriptions).toEqual([
        expect.objectContaining({ jobId: 'job-456', jobType: 'chunked' }),
      ]);
    });
  });

  describe('error mapping (StandardChatHandler contract)', () => {
    // These tests lock the exact error message strings that
    // StandardChatHandler.ts:210-222 pattern-matches to render its three
    // user-facing messages. Changing the wording here without updating
    // StandardChatHandler would silently regress the UX.

    it('surfaces "does not contain an audio track" verbatim from the extractor', async () => {
      extractorMocks.extractAudioFromVideo.mockRejectedValue(
        new Error(
          'The video file does not contain an audio track. Cannot extract audio from a video-only file.',
        ),
      );
      fsMocks.stat.mockResolvedValue({
        size: 1024 * 1024,
      } as any);

      const { processor } = makeProcessor();
      const result = await processor.execute(audioContext('silent.m4v'));

      expect(result.errors?.length).toBeGreaterThan(0);
      expect(result.errors![0].message).toContain(
        'does not contain an audio track',
      );
    });

    it('surfaces "FFmpeg is not available" when ffmpeg is missing', async () => {
      extractorMocks.isFFmpegAvailable.mockResolvedValue(false);
      fsMocks.stat.mockResolvedValue({
        size: 1024 * 1024,
      } as any);

      const { processor } = makeProcessor();
      const result = await processor.execute(audioContext('clip.m4v'));

      expect(result.errors?.length).toBeGreaterThan(0);
      expect(result.errors![0].message).toContain('FFmpeg is not available');
      // Extraction must not be attempted when ffmpeg isn't available.
      expect(extractorMocks.extractAudioFromVideo).not.toHaveBeenCalled();
    });

    it('wraps unknown extraction failures with "Audio extraction failed"', async () => {
      extractorMocks.extractAudioFromVideo.mockRejectedValue(
        new Error('Unsupported codec: amr'),
      );
      fsMocks.stat.mockResolvedValue({
        size: 1024 * 1024,
      } as any);

      const { processor } = makeProcessor();
      const result = await processor.execute(audioContext('weird.m4v'));

      expect(result.errors?.length).toBeGreaterThan(0);
      const message = result.errors![0].message;
      // StandardChatHandler's generic branch matches on "Audio extraction".
      expect(message).toContain('Audio extraction failed');
      expect(message).toContain('Cannot transcribe video file');
      // Note: the original extractor error context is intentionally NOT
      // preserved — the FileProcessor replaces it with a generic message.
      // If this changes, surface it deliberately (StandardChatHandler relies
      // on the "Audio extraction" substring for its generic-error branch).
    });

    it('throws "FFmpeg is not available" for a video when isFFmpegAvailable is false', async () => {
      extractorMocks.isFFmpegAvailable.mockResolvedValue(false);
      fsMocks.stat.mockResolvedValue({
        size: 1024 * 1024,
      } as any);

      const { processor } = makeProcessor();
      const result = await processor.execute(
        audioContext('clip.mov', 'https://blob.com/clip.mov'),
      );

      expect(result.errors?.length).toBeGreaterThan(0);
      expect(result.errors![0].message).toContain('FFmpeg is not available');
    });
  });

  describe('extracted-audio cleanup', () => {
    it('cleans up extracted audio even when Whisper throws', async () => {
      const extractedPath = '/tmp/clip.m4v_audio.mp3';
      extractorMocks.extractAudioFromVideo.mockResolvedValue({
        outputPath: extractedPath,
      });
      whisperMocks.transcribe.mockRejectedValue(new Error('Whisper down'));
      fsMocks.stat.mockResolvedValue({
        size: 1024 * 1024,
      } as any);

      const { processor, mockFileService } = makeProcessor();
      await processor.execute(audioContext('clip.m4v'));

      // The extracted audio temp file must be reclaimed even on failure.
      expect(mockFileService.cleanupFile).toHaveBeenCalledWith(extractedPath);
    });
  });
});
