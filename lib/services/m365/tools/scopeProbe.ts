/**
 * Consent scope probe for the M365 toolset (fourth pass B4): each distinct
 * catalog scope is probed with a single-scope delegated token mint — granted
 * scopes go in the granted set, consent gaps stay out — so listTools() can
 * omit tools that can only fail. Partial consent silently shrinks the toolset.
 *
 * Cache posture mirrors groupMembership.ts: in-process per-user TTL cache,
 * bounded, in-flight dedupe, and a short negative cache when the probe
 * itself fails (not-connected / Graph outage) so a broken session doesn't
 * hammer the token endpoint. Probe failure ⇒ empty set ⇒ empty listing.
 *
 * A scope whose mint fails for a reason other than consent (an outage of
 * the token endpoint) is neither granted nor refused: it is UNVERIFIED.
 * Unverified scopes are reported apart from the granted ones, so a caller
 * can say "could not be checked" instead of "not granted", and they are
 * probed again after the short TTL while the granted answers keep theirs.
 */
import { Session } from 'next-auth';
import { NextRequest } from 'next/server';

import { M365_TOOL_SCOPES } from '@/lib/services/m365/tools/toolCatalog';

/** How long a consent answer (granted or refused) is trusted. */
export const SCOPE_PROBE_TTL_MS = 15 * 60 * 1000;
/**
 * How long a failed answer is kept before it is asked again: for a probe
 * that verified nothing at all, and for the unverified scopes of a probe
 * that verified some.
 */
export const SCOPE_PROBE_RETRY_MS = 60 * 1000;
const MAX_CACHE_ENTRIES = 2000;

/** What a consent probe learned about the catalog's scopes. */
export interface ScopeProbeResult {
  /** Scopes a token was minted for. */
  granted: Set<string>;
  /**
   * Scopes whose mint failed for a reason other than missing consent, so
   * nothing is known about them. A scope in neither set was refused for
   * lack of consent.
   */
  unverified: Set<string>;
}

interface CacheEntry {
  result: ScopeProbeResult;
  /** When the whole entry is dropped and every scope probed again. */
  expiresAt: number;
  /** When the unverified scopes alone are probed again. */
  recheckAt: number;
}

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<ScopeProbeResult>>();

function readCache(userId: string): CacheEntry | null {
  const entry = cache.get(userId);
  if (!entry) return null;
  if (entry.expiresAt < Date.now()) {
    cache.delete(userId);
    return null;
  }
  return entry;
}

function writeCache(userId: string, entry: CacheEntry): void {
  if (!cache.has(userId) && cache.size >= MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(userId, entry);
}

/** Mints one single-scope token per scope and sorts the answers. */
async function mintEach(
  req: NextRequest,
  scopes: readonly string[],
): Promise<ScopeProbeResult> {
  // Lazy import: static graphApi imports drag next-auth into every
  // consumer module graph (see groupMembership.ts).
  const { mintGraphToken } = await import('@/lib/services/m365/graphApi');
  const granted = new Set<string>();
  const unverified = new Set<string>();
  await Promise.all(
    scopes.map(async (scope) => {
      try {
        await mintGraphToken(req, [scope]);
        granted.add(scope);
      } catch (error) {
        // consent_missing is a real answer (scope not granted); anything
        // else (not_connected, Graph outage) answers nothing.
        const kind =
          error && typeof error === 'object' && 'kind' in error
            ? (error as { kind?: string }).kind
            : undefined;
        if (kind !== 'consent_missing') unverified.add(scope);
      }
    }),
  );
  return { granted, unverified };
}

/**
 * What is known about the user's consent to each of M365_TOOL_SCOPES.
 *
 * Cached per user: a consent answer for SCOPE_PROBE_TTL_MS; a probe that
 * verified nothing for SCOPE_PROBE_RETRY_MS. When some scopes were verified
 * and others were not, the verified answers keep the long TTL and only the
 * unverified scopes are probed again, at most once per
 * SCOPE_PROBE_RETRY_MS, so one hiccup of the token endpoint does not leave
 * a group wrongly unavailable for a quarter of an hour.
 *
 * @param req - The incoming request (carries the session for the tokens).
 * @param session - The signed-in user's session; the cache key is its id.
 * @returns The granted and the unverified scopes. Never throws: without a
 *   user id both sets are empty.
 */
export async function probeScopes(
  req: NextRequest,
  session: Session,
): Promise<ScopeProbeResult> {
  const userId = session.user?.id;
  if (!userId) return { granted: new Set(), unverified: new Set() };

  const cached = readCache(userId);
  if (
    cached &&
    (cached.result.unverified.size === 0 || Date.now() < cached.recheckAt)
  ) {
    return cached.result;
  }

  const running = inFlight.get(userId);
  if (running) return running;

  const probePromise = (async (): Promise<ScopeProbeResult> => {
    try {
      // With verified answers in hand, only what is still unknown is asked.
      const fresh = await mintEach(
        req,
        cached ? [...cached.result.unverified] : M365_TOOL_SCOPES,
      );
      const result: ScopeProbeResult = {
        granted: new Set([...(cached?.result.granted ?? []), ...fresh.granted]),
        unverified: fresh.unverified,
      };
      const now = Date.now();
      const nothingVerified =
        result.granted.size === 0 && result.unverified.size > 0;
      writeCache(userId, {
        result,
        expiresAt: nothingVerified
          ? now + SCOPE_PROBE_RETRY_MS
          : (cached?.expiresAt ?? now + SCOPE_PROBE_TTL_MS),
        recheckAt: now + SCOPE_PROBE_RETRY_MS,
      });
      return result;
    } catch {
      // Only the lazy import can fail here: nothing is known.
      return { granted: new Set(), unverified: new Set(M365_TOOL_SCOPES) };
    } finally {
      inFlight.delete(userId);
    }
  })();
  inFlight.set(userId, probePromise);
  return probePromise;
}

/** Test hook — listing semantics depend on cache state. */
export function clearScopeProbeCache(): void {
  cache.clear();
  inFlight.clear();
}
