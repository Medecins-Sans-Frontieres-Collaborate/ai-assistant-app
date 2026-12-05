/**
 * The executor behind m365_open: records which groups a turn has opened,
 * so the Microsoft 365 executor lists their tools from the next model
 * round on (lib/services/m365/tools/toolGroups.ts).
 */
import {
  type M365Group,
  M365_GROUPS,
  M365_OPENED_RULES,
  M365_OPEN_TOOL_NAME,
  groupOfTool,
  groupsWithTools,
  isM365Group,
  openToolDefinition,
} from '@/lib/services/m365/tools/toolGroups';
import type {
  BuiltinExecutor,
  BuiltinToolDefinition,
  BuiltinToolResult,
} from '@/lib/services/mcp/builtinExecutor';

/**
 * What the model is told to relay when a group it asked for has no tool
 * this user can call because consent was refused for a permission it
 * needs. Such a group is not offered (see {@link offeredM365Groups}), so
 * this answers a model that named it anyway. It is never said of a group
 * whose permission merely could not be verified: that group gets
 * {@link GROUP_UNCHECKED_ADVICE}.
 */
export const GROUP_NOT_GRANTED_ADVICE =
  'The organisation has not yet granted this app the Microsoft 365 permission that part needs. Tell the user that in one sentence and that their administrator can grant it; do not guess its contents.';

/**
 * What the model is told to relay when a group's permission could not be
 * verified just now (the token service failed for a reason other than
 * consent). Nothing is known about the organisation's consent then, so the
 * answer must not claim it is missing.
 */
export const GROUP_UNCHECKED_ADVICE =
  'Microsoft 365 did not confirm access to that part just now. This is usually temporary: tell the user that in one sentence and to try again in a minute. Do not say a permission is missing, and do not guess its contents.';

export interface M365GroupOpenerOptions {
  /**
   * The groups open so far. The opener adds to this set and the Microsoft
   * 365 executor reads it, so both must be given the same one.
   */
  opened: Set<M365Group>;
  /** Every tool this user can use, whichever groups are open. */
  listAvailableTools: () => Promise<BuiltinToolDefinition[]>;
  /**
   * The groups without a usable tool only because a permission could not
   * be verified just now. Absent: no group is ever reported that way.
   */
  listUncheckedGroups?: () => Promise<readonly M365Group[]>;
  /**
   * The groups this turn offers, when the caller has already determined
   * them with {@link offeredM365Groups} to build the system prompt. Given,
   * m365_open declares exactly these for the whole turn, so the prompt and
   * the declaration cannot disagree; absent, they are determined on each
   * listing.
   */
  offeredGroups?: readonly M365Group[];
}

/**
 * The groups a turn offers this user: in the system prompt's list and as
 * the choices of m365_open, which must always agree. A group is offered
 * when the user has a tool in it, or when it could not be verified just
 * now (opening it then answers "try again shortly"). A group whose
 * permission the organisation has not granted is not offered: the turn
 * could not use it, so it pays for no text about it.
 *
 * @param options - How to list the user's tools and unchecked groups.
 * @returns The offered groups in list order; empty when the user has no
 *   usable tool at all (nothing consented, or the listing failed).
 */
export async function offeredM365Groups(
  options: Pick<
    M365GroupOpenerOptions,
    'listAvailableTools' | 'listUncheckedGroups'
  >,
): Promise<M365Group[]> {
  const usable = groupsWithTools(
    (await options.listAvailableTools()).map((tool) => tool.name),
  );
  // Nothing consented, or the listing failed: offer nothing rather than a
  // door onto an empty room.
  if (usable.length === 0) return [];
  const unchecked = (await options.listUncheckedGroups?.()) ?? [];
  return M365_GROUPS.filter(
    (group) => usable.includes(group) || unchecked.includes(group),
  );
}

/**
 * The groups a resumed turn starts with: those of the calls it paused on.
 * A turn that pauses for approval comes back as a new request, and its
 * pending calls must still find their tools declared.
 */
export function groupsOfPendingCalls(
  toolNames: readonly string[],
): Set<M365Group> {
  return new Set(toolNames.map(groupOfTool));
}

/**
 * Builds the m365_open executor.
 *
 * @returns An executor that runs inside the request (no approval pause):
 *   opening a group reads nothing from the account.
 */
export function createM365GroupOpener(
  options: M365GroupOpenerOptions,
): BuiltinExecutor {
  let rulesGiven = false;
  const namesByGroup = async (): Promise<Map<M365Group, string[]>> => {
    const byGroup = new Map<M365Group, string[]>();
    for (const tool of await options.listAvailableTools()) {
      const group = groupOfTool(tool.name);
      byGroup.set(group, [...(byGroup.get(group) ?? []), tool.name]);
    }
    return byGroup;
  };

  return {
    immediate: true,
    instructions: '',

    async listTools(): Promise<BuiltinToolDefinition[]> {
      const offered =
        options.offeredGroups ?? (await offeredM365Groups(options));
      return offered.length ? [openToolDefinition(offered)] : [];
    },

    async callTool(name: string, args: unknown): Promise<BuiltinToolResult> {
      if (name !== M365_OPEN_TOOL_NAME) {
        return { resultText: `Unknown tool: ${name}`, isError: true };
      }
      const requested = (args as { groups?: unknown } | null)?.groups;
      const groups = Array.isArray(requested)
        ? [...new Set(requested.filter(isM365Group))]
        : [];
      if (groups.length === 0) {
        return {
          resultText: 'Name at least one group to open.',
          isError: true,
        };
      }
      const byGroup = await namesByGroup();
      const usable = groups.filter((group) => byGroup.has(group));
      const missing = groups.filter((group) => !byGroup.has(group));
      const uncheckedGroups = missing.length
        ? ((await options.listUncheckedGroups?.()) ?? [])
        : [];
      const unchecked = missing.filter((group) =>
        uncheckedGroups.includes(group),
      );
      const notGranted = missing.filter(
        (group) => !uncheckedGroups.includes(group),
      );
      for (const group of usable) options.opened.add(group);

      const lines: string[] = [];
      if (usable.length) {
        lines.push(
          `Opened: ${usable.join(', ')}. Tools now available: ${usable
            .flatMap((group) => byGroup.get(group) ?? [])
            .join(', ')}.`,
        );
      }
      if (unchecked.length) {
        lines.push(
          `Could not be checked just now: ${unchecked.join(', ')}. ${GROUP_UNCHECKED_ADVICE}`,
        );
      }
      if (notGranted.length) {
        lines.push(
          `Not available for this account: ${notGranted.join(', ')}. ${GROUP_NOT_GRANTED_ADVICE}`,
        );
      }
      if (usable.length && !rulesGiven) {
        rulesGiven = true;
        lines.push(M365_OPENED_RULES);
      }
      return { resultText: lines.join('\n'), isError: usable.length === 0 };
    },

    recordOutput(_name, _args, result): string {
      // The rules are for the model; the user sees what was opened.
      return result.resultText.split('\n')[0];
    },
  };
}
