import { DIGEST_MAX_WINDOW_MS } from '@/lib/services/m365/digest/digestWindow';
import {
  TriagePeriodError,
  resolveTriageWindow,
} from '@/lib/services/m365/triage/triageWindow';

import { describe, expect, it } from 'vitest';

// A Wednesday.
const NOW = new Date('2026-11-25T10:00:00Z');

describe('resolveTriageWindow', () => {
  it('covers since the last working day when no period is given, and says so', () => {
    const resolved = resolveTriageWindow({}, NOW);
    expect(resolved.basis).toBe('default');
    expect(resolved.window.preset).toBe('lastWorkday');
    expect(resolved.window.endIso).toBe(NOW.toISOString());
    expect(Date.parse(resolved.window.startIso)).toBeLessThan(NOW.getTime());
    expect(
      NOW.getTime() - Date.parse(resolved.window.startIso),
    ).toBeLessThanOrEqual(2 * 86_400_000);
  });

  it('uses a stated period, reading a bare date as midnight UTC', () => {
    const resolved = resolveTriageWindow(
      { since: '2026-11-20', until: '2026-11-23T12:00:00Z' },
      NOW,
    );
    expect(resolved).toEqual({
      window: {
        startIso: '2026-11-20T00:00:00.000Z',
        endIso: '2026-11-23T12:00:00.000Z',
        preset: 'custom',
      },
      basis: 'stated',
      shortened: false,
    });
  });

  it('reads an end in the future as now', () => {
    const resolved = resolveTriageWindow(
      { since: '2026-11-24', until: '2026-12-31' },
      NOW,
    );
    expect(resolved.window.endIso).toBe(NOW.toISOString());
  });

  it('keeps a period exactly at the limit and shortens one past it', () => {
    const atLimit = new Date(NOW.getTime() - DIGEST_MAX_WINDOW_MS);
    expect(
      resolveTriageWindow({ since: atLimit.toISOString() }, NOW).shortened,
    ).toBe(false);
    const past = resolveTriageWindow(
      { since: new Date(atLimit.getTime() - 60_000).toISOString() },
      NOW,
    );
    expect(past.shortened).toBe(true);
    expect(past.window.startIso).toBe(atLimit.toISOString());
  });

  it.each([
    [{ since: 'last week' }, /not an ISO 8601/],
    [{ since: 7 }, /must be an ISO 8601/],
    [{ since: '2026-12-01' }, /in the past/],
    [{ since: '2026-11-24', until: '2026-11-23' }, /before until/],
  ])('refuses %j', (args, message) => {
    expect(() => resolveTriageWindow(args, NOW)).toThrow(TriagePeriodError);
    expect(() => resolveTriageWindow(args, NOW)).toThrow(message);
  });
});
