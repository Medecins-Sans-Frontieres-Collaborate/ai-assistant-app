/**
 * Per-day budgets for optional in-turn tools (web search, code interpreter).
 *
 * These enforce with a DEGRADE, not an abort. By the time an enricher runs,
 * the streaming Response has already been returned to the client and the HTTP
 * status is committed to 200 — so there is no clean way to "reject" the
 * request, and aborting the socket surfaces as an opaque
 * NS_ERROR_NET_PARTIAL_TRANSFER. Skipping the tool and letting the model
 * answer without it is both better UX and cheaper: the prompt tokens are
 * already spent either way.
 *
 * Reuses the resolved policy from ChatContext.limits rather than re-resolving,
 * so a 60s cache boundary cannot make one request see two different policies.
 */
import { ChatContext } from '@/lib/services/chat/pipeline/ChatContext';
import { applyMode, meteredCells } from '@/lib/services/limits/enforcement';
import { capOf } from '@/lib/services/limits/recordedCap';
import { ResolvedLimit } from '@/lib/services/limits/resolver';
import { release, reserve } from '@/lib/services/limits/usageStore';

import { sanitizeForLog } from '@/lib/utils/server/log/logSanitization';

/** One unit of a tool budget, as reserved for a call. */
export interface ToolBudgetReservation {
  /** Whether the tool may run; false only for an enforced denial. */
  allowed: boolean;
  /**
   * Gives the unit back, for a call that was then never made. Present only
   * when a counter was actually debited (not for an unlimited caller,
   * observe mode or a fail-open), so giving back can never lower usage that
   * was not charged. Best-effort: it never throws.
   */
  refund?: () => Promise<void>;
}

const ALLOWED: ToolBudgetReservation = { allowed: true };

/**
 * Reserves one unit of `limitKey` for this request.
 *
 * Returns true when the tool may run — including when no policy is authored,
 * unlimited for this caller, in observe mode, or when storage failed and the
 * policy says fail open. Only an actual enforced denial returns false.
 */
export async function consumeToolBudget(
  context: ChatContext,
  limitKey: string,
): Promise<boolean> {
  return (await reserveToolBudget(context, limitKey)).allowed;
}

/**
 * Reserves one unit of `limitKey` like {@link consumeToolBudget}, and also
 * hands back the means to return it. For callers that must charge before
 * they know whether the call can be made at all (a remote connector that
 * may turn out to be unreachable).
 *
 * @param context - The turn, whose resolved limits policy is reused.
 * @param limitKey - The per-day limit to charge one unit of.
 * @returns The reservation; `allowed` follows the rules of
 *   consumeToolBudget. Never throws: a failure is logged and allowed.
 *
 * @example
 * const unit = await reserveToolBudget(context, limitKey);
 * if (!unit.allowed) return budgetMessage;
 * try { await connect(); } catch (e) { await unit.refund?.(); throw e; }
 */
export async function reserveToolBudget(
  context: ChatContext,
  limitKey: string,
): Promise<ToolBudgetReservation> {
  const limits = context.limits;
  if (!limits) return ALLOWED;

  try {
    const { policy, principal, active } = limits;
    // Same posture as guardLimit: no subject id, nothing to count under.
    if (!principal.userId) return ALLOWED;
    const userId = principal.userId;
    const cells = meteredCells(
      policy,
      principal,
      limitKey,
      undefined,
      undefined,
      active,
    );
    // Unlimited for this caller → zero storage operations.
    if (cells.length === 0) return ALLOWED;

    const timezone = policy?.timezone ?? 'UTC';
    const result = await reserve(
      userId,
      'day',
      cells.map((cell) => ({
        cell: cell.limitKey,
        cost: 1,
        limit: cell.value as number,
        limitKey: cell.limitKey,
        source: cell.source,
        cap: capOf(cell),
      })),
      {
        timezone,
        failMode: policy?.failMode ?? 'open',
      },
    );
    if (result.allowed || !result.denial) {
      const debited = result.debited;
      if (!debited?.length) return ALLOWED;
      return {
        allowed: true,
        refund: () =>
          release(userId, 'day', debited, { timezone }).catch((error) => {
            console.error(
              `[limits] tool budget refund failed for ${sanitizeForLog(limitKey)}: ${sanitizeForLog(error)}`,
            );
          }),
      };
    }

    const decision = applyMode(policy, principal, {
      limitKey: result.denial.limitKey,
      limit: result.denial.limit,
      used: result.denial.used,
      ...(result.denial.unavailable ? { unavailable: true } : {}),
      resetAt: result.denial.resetAt,
      // The layer that produced the cap — the audit line is what an admin
      // watches in observe mode, and it used to say 'global' for every tool
      // denial whatever override actually decided.
      source: (result.denial.source ?? 'global') as ResolvedLimit['source'],
    });
    return { allowed: decision.allowed };
  } catch (error) {
    console.error(
      `[limits] tool budget FAIL-OPEN for ${sanitizeForLog(limitKey)}: ${sanitizeForLog(error)}`,
    );
    return ALLOWED;
  }
}
