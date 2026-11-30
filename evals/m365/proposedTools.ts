/**
 * The Microsoft 365 tools as the intent eval presents them
 * (evals/m365Intent.eval.ts). Everything here is the app's own: the group
 * list and m365_open from lib/services/m365/tools/toolGroups.ts and the
 * tool wording from lib/services/m365/tools/toolCatalog.ts. Nothing runs
 * against Graph; the eval reads only what the model would call.
 */
import {
  type M365ToolSpec,
  M365_TOOL_SPECS,
} from '@/lib/services/m365/tools/toolCatalog';
import {
  M365_LISTED_GROUPS,
  M365_SHARED_MAILBOX_ONLY_TOOLS,
  groupOfTool,
  openToolDefinition,
} from '@/lib/services/m365/tools/toolGroups';

export {
  M365_INDEX_SECTION,
  M365_OPENED_RULES,
  groupOfTool,
} from '@/lib/services/m365/tools/toolGroups';

export const M365_OPEN_TOOL: M365ToolSpec = {
  ...openToolDefinition(M365_LISTED_GROUPS),
  scopes: [],
};

/** The tools a group opens for a user with no shared mailbox. */
export function toolsOfGroups(groups: readonly string[]): M365ToolSpec[] {
  return M365_TOOL_SPECS.filter(
    (spec) =>
      !M365_SHARED_MAILBOX_ONLY_TOOLS.has(spec.name) &&
      groups.includes(groupOfTool(spec.name)),
  );
}
