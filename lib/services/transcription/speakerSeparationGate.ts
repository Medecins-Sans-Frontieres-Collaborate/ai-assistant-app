/**
 * Decides whether a recording can be transcribed with speaker separation.
 *
 * Speaker separation runs on one path only: a synchronous Azure Speech fast
 * transcription request with diarization, awaited inside the chat pipeline's
 * file stage. This module is the single place that says when that request
 * may be made. When it may not, the recording is transcribed as plain text by
 * the path it would have used anyway and the transcript says why speakers
 * were not separated (`SpeakerSeparationUnavailableReason`).
 *
 * Limits come from the 2025-10-15 REST reference (Transcriptions - Transcribe,
 * `audio` parameter: "shorter than 2 hours in audio duration and smaller than
 * 250 MB in size"), which is stricter than the how-to page (5 hours, 500 MB).
 * The stricter one is used: a request the service refuses costs a whole
 * upload before the fallback can start.
 */
import {
  SpeakerSeparationUnavailableReason,
  getAzureSpeechLocales,
} from '@/lib/constants/transcriptionLanguages';

/**
 * Largest audio sent with speaker separation, in bytes. Decimal megabytes:
 * the reference does not say which megabyte it means, and the smaller reading
 * is the safe one.
 */
export const SPEAKER_SEPARATION_MAX_SIZE = 250 * 1000 * 1000;

/** Longest audio sent with speaker separation, in seconds (2 hours). */
export const SPEAKER_SEPARATION_MAX_DURATION_SECONDS = 2 * 60 * 60;

/**
 * How many seconds of audio the fast transcription service is assumed to get
 * through per second of waiting, diarization included. Deliberately low: an
 * overestimate lets a request start that cannot finish in the stage budget,
 * and the turn then loses its transcript; an underestimate only sends a long
 * recording to the plain path with a notice.
 */
export const SPEAKER_SEPARATION_ASSUMED_SPEEDUP = 20;

/**
 * Time kept back from the stage budget for everything around the request
 * (upload, response parsing, cleanup), in milliseconds.
 */
export const SPEAKER_SEPARATION_BUDGET_MARGIN_MS = 15_000;

/** What is known about a recording when the decision is made. */
export interface SpeakerSeparationCheck {
  /** The chosen recording language (Whisper token code); undefined = automatic. */
  language?: string;
  /** Whether the server has an Azure Speech endpoint. */
  speechConfigured: boolean;
  /** Size of the audio that would be sent, in bytes. */
  audioSizeBytes: number;
  /** Duration of that audio in seconds; undefined when it could not be measured. */
  durationSeconds?: number;
  /**
   * Time left before the calling stage is abandoned, in milliseconds;
   * undefined when the caller has no deadline.
   */
  remainingBudgetMs?: number;
}

/**
 * Longest recording that is expected to finish within a time budget.
 *
 * @param remainingBudgetMs - Time left before the caller gives up.
 * @returns The duration in seconds; 0 when the margin alone uses the budget.
 */
export function maxSeparableDurationSeconds(remainingBudgetMs: number): number {
  const usableMs = Math.max(
    0,
    remainingBudgetMs - SPEAKER_SEPARATION_BUDGET_MARGIN_MS,
  );
  return (usableMs / 1000) * SPEAKER_SEPARATION_ASSUMED_SPEEDUP;
}

/**
 * Finds what stops a recording from being transcribed with speaker
 * separation.
 *
 * Checks run from what the user can change (language) to what they cannot
 * (server setup), then the recording itself. An unmeasured duration and a
 * missing deadline block nothing: the size limit still applies, and a refused
 * request falls back with `serviceFailed`.
 *
 * @param check - The recording and its surroundings.
 * @returns The reason separation is unavailable, or null when the request may
 *   be made.
 */
export function findSpeakerSeparationBlocker(
  check: SpeakerSeparationCheck,
): SpeakerSeparationUnavailableReason | null {
  if (!check.language) return 'noLanguage';
  if (getAzureSpeechLocales(check.language).length === 0) {
    return 'unsupportedLanguage';
  }
  if (!check.speechConfigured) return 'notConfigured';
  if (check.audioSizeBytes > SPEAKER_SEPARATION_MAX_SIZE) return 'tooLarge';

  if (check.durationSeconds !== undefined) {
    if (check.durationSeconds > SPEAKER_SEPARATION_MAX_DURATION_SECONDS) {
      return 'tooLong';
    }
    if (
      check.remainingBudgetMs !== undefined &&
      check.durationSeconds >
        maxSeparableDurationSeconds(check.remainingBudgetMs)
    ) {
      return 'tooLong';
    }
  }
  return null;
}
