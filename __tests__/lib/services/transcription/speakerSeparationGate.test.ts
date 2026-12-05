/**
 * The gate of a speaker-separated transcription request: every reason it can
 * be refused, in the order the user can act on them, with each limit
 * bracketed on both sides.
 */
import {
  SPEAKER_SEPARATION_ASSUMED_SPEEDUP,
  SPEAKER_SEPARATION_BUDGET_MARGIN_MS,
  SPEAKER_SEPARATION_MAX_DURATION_SECONDS,
  SPEAKER_SEPARATION_MAX_SIZE,
  SpeakerSeparationCheck,
  findSpeakerSeparationBlocker,
  maxSeparableDurationSeconds,
} from '@/lib/services/transcription/speakerSeparationGate';

import { describe, expect, it } from 'vitest';

/** A 40 minute English meeting, about 37 MB of extracted audio. */
const MEETING: SpeakerSeparationCheck = {
  language: 'en',
  speechConfigured: true,
  audioSizeBytes: 37 * 1000 * 1000,
  durationSeconds: 40 * 60,
};

describe('findSpeakerSeparationBlocker', () => {
  it('lets an ordinary meeting through', () => {
    expect(findSpeakerSeparationBlocker(MEETING)).toBeNull();
  });

  it('needs a chosen language', () => {
    expect(
      findSpeakerSeparationBlocker({ ...MEETING, language: undefined }),
    ).toBe('noLanguage');
    expect(findSpeakerSeparationBlocker({ ...MEETING, language: '' })).toBe(
      'noLanguage',
    );
  });

  it('needs a language Azure Speech covers', () => {
    // Somali is experimental for Whisper and native for Azure Speech;
    // Haitian Creole has no Azure Speech locale.
    expect(
      findSpeakerSeparationBlocker({ ...MEETING, language: 'so' }),
    ).toBeNull();
    expect(findSpeakerSeparationBlocker({ ...MEETING, language: 'ht' })).toBe(
      'unsupportedLanguage',
    );
  });

  it('needs a configured Speech endpoint', () => {
    expect(
      findSpeakerSeparationBlocker({ ...MEETING, speechConfigured: false }),
    ).toBe('notConfigured');
  });

  it('reports what the user can change before what they cannot', () => {
    expect(
      findSpeakerSeparationBlocker({
        language: undefined,
        speechConfigured: false,
        audioSizeBytes: SPEAKER_SEPARATION_MAX_SIZE + 1,
        durationSeconds: SPEAKER_SEPARATION_MAX_DURATION_SECONDS + 1,
      }),
    ).toBe('noLanguage');
    expect(
      findSpeakerSeparationBlocker({
        ...MEETING,
        speechConfigured: false,
        audioSizeBytes: SPEAKER_SEPARATION_MAX_SIZE + 1,
      }),
    ).toBe('notConfigured');
  });

  it('brackets the size limit', () => {
    expect(
      findSpeakerSeparationBlocker({
        ...MEETING,
        audioSizeBytes: SPEAKER_SEPARATION_MAX_SIZE,
      }),
    ).toBeNull();
    expect(
      findSpeakerSeparationBlocker({
        ...MEETING,
        audioSizeBytes: SPEAKER_SEPARATION_MAX_SIZE + 1,
      }),
    ).toBe('tooLarge');
  });

  it('uses the stricter documented limits: 250 MB and 2 hours', () => {
    expect(SPEAKER_SEPARATION_MAX_SIZE).toBe(250_000_000);
    expect(SPEAKER_SEPARATION_MAX_DURATION_SECONDS).toBe(7200);
  });

  it('brackets the duration limit', () => {
    expect(
      findSpeakerSeparationBlocker({
        ...MEETING,
        durationSeconds: SPEAKER_SEPARATION_MAX_DURATION_SECONDS,
      }),
    ).toBeNull();
    expect(
      findSpeakerSeparationBlocker({
        ...MEETING,
        durationSeconds: SPEAKER_SEPARATION_MAX_DURATION_SECONDS + 0.5,
      }),
    ).toBe('tooLong');
  });

  it('brackets what fits in the time the stage has left', () => {
    const remainingBudgetMs = 150_000;
    const fits = maxSeparableDurationSeconds(remainingBudgetMs);
    expect(
      findSpeakerSeparationBlocker({
        ...MEETING,
        durationSeconds: fits,
        remainingBudgetMs,
      }),
    ).toBeNull();
    expect(
      findSpeakerSeparationBlocker({
        ...MEETING,
        durationSeconds: fits + 1,
        remainingBudgetMs,
      }),
    ).toBe('tooLong');
    // The same recording with no deadline is only bound by the 2 hours.
    expect(
      findSpeakerSeparationBlocker({ ...MEETING, durationSeconds: fits + 1 }),
    ).toBeNull();
  });

  it('refuses any measured recording once the budget is spent', () => {
    expect(
      findSpeakerSeparationBlocker({
        ...MEETING,
        durationSeconds: 5,
        remainingBudgetMs: -1_000,
      }),
    ).toBe('tooLong');
  });

  it('does not block a recording it could not measure', () => {
    expect(
      findSpeakerSeparationBlocker({
        ...MEETING,
        durationSeconds: undefined,
        remainingBudgetMs: 1_000,
      }),
    ).toBeNull();
  });
});

describe('maxSeparableDurationSeconds', () => {
  it('scales the budget left after the margin by the assumed speed', () => {
    expect(
      maxSeparableDurationSeconds(SPEAKER_SEPARATION_BUDGET_MARGIN_MS + 60_000),
    ).toBe(60 * SPEAKER_SEPARATION_ASSUMED_SPEEDUP);
  });

  it('is zero at and below the margin', () => {
    expect(
      maxSeparableDurationSeconds(SPEAKER_SEPARATION_BUDGET_MARGIN_MS),
    ).toBe(0);
    expect(maxSeparableDurationSeconds(0)).toBe(0);
    expect(maxSeparableDurationSeconds(-5_000)).toBe(0);
  });
});
