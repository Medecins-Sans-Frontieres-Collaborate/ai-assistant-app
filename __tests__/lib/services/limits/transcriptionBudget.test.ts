/**
 * guardTranscriptionMinutes' refund contract: minutes that were actually
 * debited come back with a `release`, and only those. A transcription that
 * fails or is cancelled must be able to give its minutes back; a fail-open
 * reservation (nothing written) must not hand out a refund.
 */
import { guardTranscriptionMinutes } from '@/lib/services/limits/transcriptionBudget';
import { release, reserve } from '@/lib/services/limits/usageStore';

import { getAudioDuration } from '@/lib/utils/server/audio/audioSplitter';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const LIMIT_KEY = 'feature.transcription.minutesPerDay';

vi.mock('@/lib/services/limits/enforcement', () => ({
  currentPolicy: vi
    .fn()
    .mockResolvedValue({ timezone: 'Europe/Amsterdam', failMode: 'open' }),
  meteredCells: vi
    .fn()
    .mockReturnValue([
      { limitKey: 'feature.transcription.minutesPerDay', value: 120 },
    ]),
  applyMode: vi.fn().mockReturnValue({ allowed: false }),
  denialMessage: vi.fn().mockReturnValue('limits unavailable'),
}));

vi.mock('@/lib/services/limits/principal', () => ({
  buildPrincipal: vi.fn().mockReturnValue({ userId: 'user-1' }),
}));

vi.mock('@/lib/services/limits/recordedCap', () => ({
  capOf: vi.fn().mockReturnValue(undefined),
}));

vi.mock('@/lib/services/limits/usageStore', () => ({
  reserve: vi.fn(),
  release: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@/lib/utils/server/audio/audioSplitter', () => ({
  getAudioDuration: vi.fn(),
}));

const session = { user: { id: 'user-1' } } as never;
const AUDIO_PATH = '/tmp/weekly-sync_audio.mp3';

beforeEach(() => {
  vi.clearAllMocks();
  // 89 minutes 20 seconds: charged as 90 whole minutes.
  vi.mocked(getAudioDuration).mockResolvedValue(89 * 60 + 20);
});

describe('guardTranscriptionMinutes', () => {
  it('returns a release that gives back exactly what was debited', async () => {
    const debited = [
      { cell: LIMIT_KEY, cost: 90, limit: 120, limitKey: LIMIT_KEY },
    ];
    vi.mocked(reserve).mockResolvedValue({ allowed: true, debited });

    const result = await guardTranscriptionMinutes(session, AUDIO_PATH);

    expect(result.allowed).toBe(true);
    expect(vi.mocked(reserve).mock.calls[0][2]).toEqual([
      expect.objectContaining({ cell: LIMIT_KEY, cost: 90, limit: 120 }),
    ]);
    // Nothing is refunded until the caller asks.
    expect(release).not.toHaveBeenCalled();
    await result.release!();
    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith('user-1', 'day', debited, {
      timezone: 'Europe/Amsterdam',
    });
  });

  it('hands out no release when storage failed open and nothing was written', async () => {
    vi.mocked(reserve).mockResolvedValue({ allowed: true, failedOpen: true });
    const result = await guardTranscriptionMinutes(session, AUDIO_PATH);
    expect(result).toEqual({ allowed: true });
  });

  it('hands out no release with a denial', async () => {
    vi.mocked(reserve).mockResolvedValue({
      allowed: false,
      denial: { limitKey: LIMIT_KEY, limit: 120, used: 100 },
    } as never);
    const result = await guardTranscriptionMinutes(session, AUDIO_PATH);
    expect(result.allowed).toBe(false);
    expect(result.message).toContain('100/120 minutes used');
    expect(result.release).toBeUndefined();
  });

  it('fails open, with nothing to release, when the recording cannot be probed', async () => {
    vi.mocked(getAudioDuration).mockRejectedValue(
      new Error('FFprobe is not available. Required for audio splitting.'),
    );
    const result = await guardTranscriptionMinutes(session, AUDIO_PATH);
    expect(result).toEqual({ allowed: true });
    expect(reserve).not.toHaveBeenCalled();
  });
});
