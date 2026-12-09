import { renderHook, waitFor } from '@testing-library/react';

import { useTranscriptionPolling } from '@/client/hooks/transcription/useTranscriptionPolling';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stores = vi.hoisted(() => ({
  chat: {} as Record<string, any>,
  conversations: {} as Record<string, any>,
  input: {} as Record<string, any>,
  updateMessage: vi.fn(),
  activateFile: vi.fn(),
}));
vi.mock('@/client/stores/chatStore', () => ({
  useChatStore: (selector: (state: any) => any) => selector(stores.chat),
}));
vi.mock('@/client/stores/chatInputStore', () => ({
  useChatInputStore: (selector: (state: any) => any) => selector(stores.input),
}));
vi.mock('@/client/stores/conversationStore', () => ({
  useConversationStore: Object.assign(
    (selector: (state: any) => any) => selector(stores.conversations),
    { getState: () => stores.conversations },
  ),
}));

describe('polling preserves transcript language caution', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stores.chat = {
      pendingConversationTranscription: {
        conversationId: 'conv',
        jobId: 'job-1',
        filename: 'audio.wav',
        messageIndex: 0,
        startedAt: Date.now(),
        totalChunks: 1,
        languageMetadata: { language: 'ht', officiallySupported: false },
      },
      setConversationTranscriptionPending: vi.fn(),
      updateTranscriptionProgress: vi.fn(),
      setTranscriptionReconnecting: vi.fn(),
    };
    stores.conversations = {
      conversations: [],
      updateMessageWithTranscript: stores.updateMessage,
      updateConversation: vi.fn(),
      activateFile: stores.activateFile,
    };
    stores.input = {
      pendingTranscriptions: new Map(),
      updateTranscriptionStatus: vi.fn(),
      removePendingTranscription: vi.fn(),
      setTextFieldValue: vi.fn(),
      setFilePreviews: vi.fn(),
    };
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each(['inline', 'blob', 'old endpoint'])(
    'retains metadata for %s completion without adding warning text to speech',
    async (mode) => {
      const transcript =
        mode === 'blob' ? 'spoken content '.repeat(1000) : 'spoken content';
      const serverMetadata =
        mode === 'old endpoint'
          ? undefined
          : { language: 'so', officiallySupported: false };
      const expectedMetadata =
        serverMetadata ??
        stores.chat.pendingConversationTranscription.languageMetadata;
      vi.stubGlobal(
        'fetch',
        vi.fn(async (url: string) => {
          const data = url.includes('/status/')
            ? {
                status: 'Succeeded',
                transcript,
                jobType: 'chunked',
                languageMetadata: serverMetadata,
              }
            : url.endsWith('/store')
              ? {
                  filename: 'audio.wav',
                  jobId: 'job-1',
                  blobPath: 'stored-transcript',
                  expiresAt: '2030-01-01T00:00:00.000Z',
                }
              : {};
          return new Response(JSON.stringify({ data }), { status: 200 });
        }),
      );
      const { unmount } = renderHook(() => useTranscriptionPolling());
      await waitFor(() => expect(stores.activateFile).toHaveBeenCalled());
      expect(stores.updateMessage).toHaveBeenCalledWith(
        'conv',
        0,
        expect.any(String),
        'audio.wav',
        'job-1',
        expectedMetadata,
      );
      expect(
        stores.activateFile.mock.calls[0][1].processedContent,
      ).toMatchObject({
        type: 'transcript',
        content: transcript,
        languageMetadata: expectedMetadata,
      });
      expect(stores.updateMessage.mock.calls[0][2]).not.toContain(
        'officiallySupported',
      );
      unmount();
    },
  );

  describe('speakers-not-separated notice of a chunked fallback job', () => {
    /** What FileProcessor records with the pending job (never on the placeholder). */
    const requested = {
      language: 'en',
      officiallySupported: true,
      speakerSeparationUnavailable: 'tooLong',
    };

    const stubStatus = (data: Record<string, unknown>): void => {
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async (url: string) =>
            new Response(
              JSON.stringify({ data: url.includes('/status/') ? data : {} }),
              { status: 200 },
            ),
        ),
      );
    };

    beforeEach(() => {
      stores.chat.pendingConversationTranscription.languageMetadata = requested;
      stores.chat.pendingConversationTranscription.filename =
        'Weekly sync (2026-11-30).mp4';
    });

    it.each([
      [
        'the job reports its own metadata',
        { language: 'en', officiallySupported: true, engine: 'whisper' },
        {
          language: 'en',
          officiallySupported: true,
          engine: 'whisper',
          speakerSeparationUnavailable: 'tooLong',
        },
      ],
      ['the job reports none', undefined, requested],
    ])(
      'reaches the finished transcript when %s',
      async (_name, serverMetadata, expected) => {
        stubStatus({
          status: 'Succeeded',
          transcript: 'Good afternoon. Shall we start?',
          jobType: 'chunked',
          languageMetadata: serverMetadata,
        });
        const { unmount } = renderHook(() => useTranscriptionPolling());
        await waitFor(() => expect(stores.updateMessage).toHaveBeenCalled());
        // The server knows the language only; the reason comes from the
        // request and must survive onto the message.
        expect(stores.updateMessage).toHaveBeenCalledWith(
          'conv',
          0,
          '[Transcript: Weekly sync (2026-11-30).mp4]\nGood afternoon. Shall we start?',
          'Weekly sync (2026-11-30).mp4',
          'job-1',
          expected,
        );
        expect(
          stores.activateFile.mock.calls[0][1].processedContent
            .languageMetadata,
        ).toEqual(expected);
        unmount();
      },
    );

    it('is not written onto a job that failed', async () => {
      stubStatus({
        status: 'Failed',
        error: 'Chunk 3 failed after 3 attempts',
        errorClass: 'permanent',
        jobType: 'chunked',
      });
      const { unmount } = renderHook(() => useTranscriptionPolling());
      await waitFor(() => expect(stores.updateMessage).toHaveBeenCalled());
      // No metadata argument: "transcribed without speaker labels" would be
      // untrue of a recording that was not transcribed.
      expect(stores.updateMessage.mock.calls[0]).toHaveLength(5);
      expect(JSON.stringify(stores.updateMessage.mock.calls[0])).not.toContain(
        'speakerSeparationUnavailable',
      );
      expect(stores.activateFile).not.toHaveBeenCalled();
      unmount();
    });
  });
});
