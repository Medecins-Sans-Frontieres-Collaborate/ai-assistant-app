/**
 * Azure AI Speech fast transcription service.
 *
 * Synchronous speech-to-text for languages the hosted Whisper API rejects
 * (for example Somali `so` → `so-SO`) and as a user-selectable alternative
 * engine for languages both services support. A separate model family from
 * Whisper: output quality differs per language and must be judged on its own.
 *
 * API: POST {endpoint}/speechtotext/transcriptions:transcribe
 * Multipart form: `audio` (file) + `definition` (JSON with `locales`).
 * Limits: audio under 5 hours and under 500 MB — large uploads need no
 * chunking on this path, unlike Whisper's 25 MB cap.
 *
 * Speaker separation (`separateSpeakers`): the definition gains
 * `diarization: { enabled: true, maxSpeakers }` and the response's
 * `phrases[]` then carry an integer `speaker` each. Those become
 * "Speaker N: text" paragraphs (the convention of speakerParagraphs.ts).
 * Field names checked against the 2025-10-15 REST reference
 * (Transcriptions - Transcribe) and the how-to page below on 2026-12-04.
 *
 * @see https://learn.microsoft.com/azure/ai-services/speech-service/fast-transcription-create
 */
import {
  cleanUpFiles,
  isBase64,
  saveBase64AsFile,
} from '@/lib/services/transcription/common';

import {
  getCognitiveServicesAuthHeaders,
  resolveSpeechEndpoint,
} from '@/lib/utils/server/azure/cognitiveServicesAuth';
import {
  SpeakerTurn,
  buildSpeakerParagraphs,
  genericSpeakerLabel,
} from '@/lib/utils/shared/transcription/speakerParagraphs';

import {
  ITranscriptionService,
  TranscriptionError,
  TranscriptionErrorClass,
  TranscriptionOptions,
} from '@/types/transcription';

import { getAzureSpeechLocales } from '@/lib/constants/transcriptionLanguages';
import fs from 'fs';
import path from 'path';

/** Fast transcription API input cap (bytes). The API also caps at 5 hours. */
export const FAST_TRANSCRIPTION_MAX_SIZE = 500 * 1024 * 1024;

const API_VERSION = '2025-10-15';

/**
 * Most speakers the fast transcription API accepts as a diarization hint
 * (documented range for `maxSpeakers`: 2 to 35).
 */
export const DIARIZATION_MAX_SPEAKERS_LIMIT = 35;

/**
 * The `maxSpeakers` hint sent with a diarization request: an upper bound, not
 * a count. Set to a large meeting rather than the API limit, because the
 * service splits one voice into several more readily the higher the bound.
 */
export const DIARIZATION_MAX_SPEAKERS = 10;

/** The `definition` form field of a fast transcription request. */
export interface FastTranscriptionDefinition {
  locales: string[];
  profanityFilterMode: 'None';
  diarization?: { enabled: true; maxSpeakers: number };
}

/** One entry of `phrases[]` in a fast transcription response (fields read here). */
export interface FastTranscriptionPhrase {
  /** Speaker number, arbitrary and 0-based. Present only with diarization. */
  speaker?: number;
  text?: string;
  offsetMilliseconds?: number;
}

/** A fast transcription response (fields read here). */
export interface FastTranscriptionResult {
  combinedPhrases?: Array<{ text?: string }>;
  phrases?: FastTranscriptionPhrase[];
}

/**
 * Builds the `definition` of a fast transcription request.
 *
 * @param locales - Candidate BCP-47 locales for the recording.
 * @param separateSpeakers - Whether to ask for diarization.
 * @returns The definition; `diarization` is present only when asked for, so
 *   an ordinary request is byte-identical to the one sent before the option
 *   existed.
 */
export function buildFastTranscriptionDefinition(
  locales: string[],
  separateSpeakers: boolean,
): FastTranscriptionDefinition {
  return {
    locales,
    // Whisper does not mask words; keep raw speech so medical and
    // testimonial content is not silently altered.
    profanityFilterMode: 'None',
    ...(separateSpeakers && {
      diarization: { enabled: true, maxSpeakers: DIARIZATION_MAX_SPEAKERS },
    }),
  };
}

/** The transcript without speakers: the service's own combined text. */
function combinedPhrasesText(result: FastTranscriptionResult): string {
  return (result.combinedPhrases ?? [])
    .map((phrase) => phrase.text ?? '')
    .join('\n')
    .trim();
}

/**
 * Turns diarized phrases into speaker turns labelled "Speaker N".
 *
 * @param phrases - The response's `phrases[]`.
 * @returns The turns in spoken order and the number of distinct speakers, or
 *   null when the phrases cannot be attributed: none has text, or one with
 *   text has no integer `speaker`.
 */
function speakerTurnsFromPhrases(
  phrases: FastTranscriptionPhrase[],
): { turns: SpeakerTurn[]; speakerCount: number } | null {
  const spoken = phrases.filter((phrase) => (phrase.text ?? '').trim());
  if (spoken.length === 0) return null;
  if (!spoken.every((phrase) => Number.isInteger(phrase.speaker))) return null;

  // The service returns phrases in spoken order; sort only when every phrase
  // says where it starts, so a response without offsets keeps its order.
  const ordered = spoken.every((phrase) =>
    Number.isFinite(phrase.offsetMilliseconds),
  )
    ? [...spoken].sort(
        (a, b) => (a.offsetMilliseconds ?? 0) - (b.offsetMilliseconds ?? 0),
      )
    : spoken;

  // The service numbers speakers arbitrarily; renumber by first appearance.
  const labels = new Map<number, string>();
  const turns = ordered.map((phrase): SpeakerTurn => {
    const speakerId = phrase.speaker as number;
    let label = labels.get(speakerId);
    if (!label) {
      // "Speaker 1", "Speaker 2", ... in order of first speech.
      label = genericSpeakerLabel(labels.size + 1);
      labels.set(speakerId, label);
    }
    return { speaker: label, text: phrase.text ?? '' };
  });
  return { turns, speakerCount: labels.size };
}

/**
 * Reads the transcript text out of a fast transcription response.
 *
 * @param result - The parsed response body.
 * @param separateSpeakers - Whether diarization was requested.
 * @returns With `separateSpeakers` and two or more speakers detected,
 *   "Speaker N: text" paragraphs separated by a blank line. Otherwise the
 *   plain combined text: a recording with one speaker gets no labels (a
 *   dictation must not become "Speaker 1: ..."), and a response without
 *   usable speaker data falls back to the text the service combined itself.
 *   '' when the response has no text.
 */
export function buildFastTranscriptText(
  result: FastTranscriptionResult,
  separateSpeakers: boolean,
): string {
  if (!separateSpeakers) return combinedPhrasesText(result);

  const attributed = speakerTurnsFromPhrases(result.phrases ?? []);
  if (!attributed) {
    if ((result.phrases ?? []).length > 0) {
      console.warn(
        '[FastTranscription] Speaker separation was requested but the response carried no usable speaker data; returning plain text',
      );
    }
    return combinedPhrasesText(result);
  }
  if (attributed.speakerCount < 2) {
    return (
      combinedPhrasesText(result) ||
      attributed.turns.map((turn) => turn.text.trim()).join(' ')
    );
  }
  return buildSpeakerParagraphs(attributed.turns);
}

/**
 * Authenticates as the application identity (Entra ID) against the Speech
 * account's custom-domain endpoint; see cognitiveServicesAuth.ts.
 */
export class FastTranscriptionService implements ITranscriptionService {
  private readonly endpoint: string | undefined;

  constructor() {
    this.endpoint = resolveSpeechEndpoint();
  }

  /** True when a Speech custom-domain endpoint is configured. */
  isAvailable(): boolean {
    return !!this.endpoint;
  }

  /**
   * Transcribes one recording synchronously.
   *
   * @param input - Path of the audio file, or its base64 content.
   * @param options - `language` (a code with an Azure Speech locale),
   *   `separateSpeakers` (ask for diarization) and `signal` (aborting it
   *   cancels the upload and the request; the call then rejects).
   * @returns The transcript text; see `buildFastTranscriptText`.
   * @throws TranscriptionError with `errorClass` 'permanent' (not configured,
   *   no locale, over the size cap, a 4xx answer), 'auth', 'rate_limit' or
   *   'transient' (network failure, cancellation, a 5xx answer).
   */
  async transcribe(
    input: string,
    options?: TranscriptionOptions,
  ): Promise<string> {
    if (!this.isAvailable()) {
      const err = new Error(
        'Azure Speech transcription is not configured (no Speech custom-domain endpoint: set AZURE_SPEECH_ENDPOINT or AZURE_OPENAI_ENDPOINT).',
      ) as TranscriptionError;
      err.errorClass = 'permanent';
      throw err;
    }

    let filePath: string;
    let shouldCleanup = false;
    if (isBase64(input)) {
      filePath = await saveBase64AsFile(input);
      shouldCleanup = true;
    } else {
      filePath = input;
    }

    try {
      const locales = getAzureSpeechLocales(options?.language);
      if (options?.language && locales.length === 0) {
        const err = new Error(
          `Azure Speech transcription has no locale for language '${options.language}'.`,
        ) as TranscriptionError;
        err.errorClass = 'permanent';
        throw err;
      }

      const audioParts = await this.readAudioWithinLimit(filePath);

      const form = new FormData();
      form.append('audio', new Blob(audioParts), path.basename(filePath));
      form.append(
        'definition',
        JSON.stringify(
          buildFastTranscriptionDefinition(
            locales,
            options?.separateSpeakers === true,
          ),
        ),
      );

      const url = `${this.endpoint}/speechtotext/transcriptions:transcribe?api-version=${API_VERSION}`;
      let authHeaders: Record<string, string>;
      try {
        authHeaders = await getCognitiveServicesAuthHeaders();
      } catch (credentialError) {
        const err = new Error(
          `Azure Speech transcription could not authenticate the application identity: ${credentialError instanceof Error ? credentialError.message : String(credentialError)}`,
        ) as TranscriptionError;
        err.errorClass = 'permanent';
        throw err;
      }

      let response: Response;
      try {
        response = await fetch(url, {
          method: 'POST',
          headers: authHeaders,
          body: form,
          signal: options?.signal,
        });
      } catch (networkError) {
        const err = new Error(
          options?.signal?.aborted
            ? 'Azure Speech transcription was cancelled before it finished.'
            : `Azure Speech transcription request failed: ${networkError instanceof Error ? networkError.message : String(networkError)}`,
        ) as TranscriptionError;
        err.errorClass = 'transient';
        throw err;
      }

      if (!response.ok) {
        throw await this.toTranscriptionError(response);
      }

      const result = (await response.json()) as FastTranscriptionResult;
      return buildFastTranscriptText(
        result,
        options?.separateSpeakers === true,
      );
    } finally {
      if (shouldCleanup) {
        void cleanUpFiles([filePath]);
      }
    }
  }

  /**
   * Read the audio into memory, enforcing the size cap on the bytes actually
   * read: no stat-then-read window, and no separate open() on the path. The
   * stream stops one byte past the cap, so an oversized file is rejected
   * without consuming the rest of it.
   */
  private async readAudioWithinLimit(
    filePath: string,
  ): Promise<Uint8Array<ArrayBuffer>[]> {
    const parts: Uint8Array<ArrayBuffer>[] = [];
    let total = 0;
    // `end` is an inclusive byte offset, so this reads at most cap + 1 bytes.
    const stream = fs.createReadStream(filePath, {
      end: FAST_TRANSCRIPTION_MAX_SIZE,
      highWaterMark: 1024 * 1024,
    });
    try {
      for await (const chunk of stream) {
        const part = new Uint8Array(chunk as Buffer);
        total += part.length;
        if (total > FAST_TRANSCRIPTION_MAX_SIZE) {
          const maxMB = FAST_TRANSCRIPTION_MAX_SIZE / (1024 * 1024);
          const sizeError = new Error(
            `Audio file exceeds the ${maxMB}MB Azure Speech transcription limit. Please upload a shorter audio file.`,
          ) as TranscriptionError;
          sizeError.errorClass = 'permanent';
          throw sizeError;
        }
        parts.push(part);
      }
    } finally {
      stream.destroy();
    }
    return parts;
  }

  private async toTranscriptionError(
    response: Response,
  ): Promise<TranscriptionError> {
    const status = response.status;
    let detail = '';
    try {
      const body = (await response.json()) as {
        error?: { code?: string; message?: string };
      };
      detail = body.error?.message || body.error?.code || '';
    } catch {
      // Non-JSON error body; status alone classifies the failure.
    }

    let errorClass: TranscriptionErrorClass = 'unknown';
    let message = detail || `HTTP ${status}`;
    let retryAfterSeconds: number | undefined;
    if (status === 429) {
      errorClass = 'rate_limit';
      const header = response.headers.get('retry-after');
      const parsed = header ? Number(header) : NaN;
      if (Number.isFinite(parsed) && parsed > 0 && parsed <= 600) {
        retryAfterSeconds = Math.ceil(parsed);
      }
      message = `The audio transcription service is currently at capacity due to high usage. Please wait ${retryAfterSeconds ?? 'a few'} seconds and try again.`;
    } else if (status === 401 || status === 403) {
      errorClass = 'auth';
      message = `Audio transcription auth failed (${status}): ${detail || 'Unauthorized'}`;
    } else if (status >= 500) {
      errorClass = 'transient';
      message = `Audio transcription service error (${status}): ${detail || 'Server error'}`;
    } else if (status >= 400) {
      errorClass = 'permanent';
      message = `Audio transcription rejected (${status}): ${detail || 'Bad request'}`;
    }

    const tagged = new Error(
      `Error transcribing with Azure Speech: ${message}`,
    ) as TranscriptionError;
    tagged.errorClass = errorClass;
    tagged.retryAfterSeconds = retryAfterSeconds;
    return tagged;
  }
}

let instance: FastTranscriptionService | undefined;
export function getFastTranscriptionService(): FastTranscriptionService {
  if (!instance) instance = new FastTranscriptionService();
  return instance;
}
