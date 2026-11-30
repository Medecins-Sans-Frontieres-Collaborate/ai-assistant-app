/**
 * The period a conversational triage covers. The chat model passes what
 * the user said or implied (`since`, `until`); with nothing given the
 * triage covers since the last working day and says so, which is how the
 * user learns they can name a period.
 */
import {
  DIGEST_MAX_WINDOW_DAYS,
  DIGEST_MAX_WINDOW_MS,
  lastWorkdayStart,
} from '@/lib/services/m365/digest/digestWindow';

import type { DigestWindow } from '@/types/m365Digest';

export interface TriageWindow {
  window: DigestWindow;
  /** Where the start came from: the request, or the default. */
  basis: 'stated' | 'default';
  /** The start was moved forward to fit the longest period a triage covers. */
  shortened: boolean;
}

/** Thrown for a period that cannot be read; the message is shown to the model. */
export class TriagePeriodError extends Error {}

function parseInstant(value: unknown, name: string): number | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new TriagePeriodError(`${name} must be an ISO 8601 date or time`);
  }
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new TriagePeriodError(
      `${name} "${value.slice(0, 40)}" is not an ISO 8601 date or time`,
    );
  }
  return parsed;
}

/**
 * Resolves the period for one triage.
 *
 * @param args - `since` and `until` as ISO 8601 strings; both optional. A
 *   date without a time is read as midnight UTC.
 * @param now - The current time.
 * @returns The window, whether it was stated, and whether it was shortened
 *   to DIGEST_MAX_WINDOW_DAYS.
 * @throws TriagePeriodError when a bound is unreadable, the start is not
 *   before the end, or the start is in the future.
 */
export function resolveTriageWindow(
  args: { since?: unknown; until?: unknown },
  now: Date = new Date(),
): TriageWindow {
  const nowMs = now.getTime();
  const since = parseInstant(args.since, 'since');
  // An end in the future is just "until now".
  const until = Math.min(parseInstant(args.until, 'until') ?? nowMs, nowMs);
  const start = since ?? lastWorkdayStart(now).getTime();
  if (start >= nowMs) {
    throw new TriagePeriodError('since must be in the past');
  }
  if (start >= until) {
    throw new TriagePeriodError('since must be before until');
  }
  const earliest = until - DIGEST_MAX_WINDOW_MS;
  const shortened = start < earliest;
  return {
    window: {
      startIso: new Date(shortened ? earliest : start).toISOString(),
      endIso: new Date(until).toISOString(),
      preset: since === null ? 'lastWorkday' : 'custom',
    },
    basis: since === null ? 'default' : 'stated',
    shortened,
  };
}

/** "the longest period a triage covers" for messages. */
export const TRIAGE_MAX_DAYS = DIGEST_MAX_WINDOW_DAYS;
