/**
 * The executor behind m365_open: records which groups a turn has opened,
 * so the Microsoft 365 executor lists their tools from the next model
 * round on (lib/services/m365/tools/toolGroups.ts).
 */
import {
  type M365Group,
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

export interface M365GroupOpenerOptions {
  /**
   * The groups open so far. The opener adds to this set and the Microsoft
   * 365 executor reads it, so both must be given the same one.
   */
  opened: Set<M365Group>;
  /** Every tool this user can use, whichever groups are open. */
  listAvailableTools: () => Promise<BuiltinToolDefinition[]>;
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
      const available = groupsWithTools(
        (await options.listAvailableTools()).map((tool) => tool.name),
      );
      // Nothing consented, or the listing failed: offer nothing rather
      // than a door onto an empty room.
      return available.length ? [openToolDefinition(available)] : [];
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
      for (const group of usable) options.opened.add(group);

      const lines: string[] = [];
      if (usable.length) {
        lines.push(
          `Opened: ${usable.join(', ')}. Tools now available: ${usable
            .flatMap((group) => byGroup.get(group) ?? [])
            .join(', ')}.`,
        );
      }
      if (missing.length) {
        lines.push(
          `Not available for this account: ${missing.join(', ')}. Tell the user this part of Microsoft 365 is not connected for them; do not guess its contents.`,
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
